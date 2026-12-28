/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FOCUS_INTERACTION_TYPES,
  FOCUS_INTERACTION_TYPES,
  normalizeFocusInteractionTypes,
} from '@/domain/constants';
import { buildFocusInteractionProviders } from '@/engine/molstarAdapter';
import { addRecord, makeAdapterFixture } from './adapter-harness';

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, any>,
  api: {
    mountViewer: vi.fn(async () => undefined),
    unmountViewer: vi.fn(),
    setPickGranularity: vi.fn(),
    setPickMode: vi.fn(),
    setActiveTool: vi.fn(),
    openToolPanel: vi.fn(),
    cancelMeasure: vi.fn(),
    setMeasureKind: vi.fn(),
    setSequenceVisible: vi.fn(),
    setProfile: vi.fn(),
    focusTarget: vi.fn(),
    clearSelection: vi.fn(),
    executeCommand: vi.fn(async () => ({ status: 'ok' })),
  },
}));

vi.mock('@/stores/studioStore', () => ({
  useStudio: (selector: (state: any) => unknown) => selector(mocks.state),
  studioApi: mocks.api,
  session: {},
  activeRepKinds: [],
}));

import { Viewport } from '@/components/viewport/Viewport';

beforeAll(() => {
  (globalThis as any).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(mocks.state, {
    ready: true,
    viewerReady: true,
    objects: [],
    busy: null,
    activeTool: null,
    toolPanel: null,
    overlays: [],
    outliner: [],
    sequenceVisible: false,
    measureKind: 'distance',
    measurePicks: [],
    snap: null,
    xrayPeek: false,
    profile: {
      mousePreset: 'modern',
      autoExpandDrawerOnCliUse: true,
      showGhostCommandEcho: true,
      enableXRayMeasurePeek: false,
      focusInteractionTypes: [...DEFAULT_FOCUS_INTERACTION_TYPES],
    },
    lighting: { preset: 'classic', background: 'white' },
    contextMenu: null,
    selection: { atomCount: 0, residueCount: 0 },
    pickGranularity: 'residue',
    pickMode: 'replace',
  });
});

afterEach(() => {
  cleanup();
});

describe('buildFocusInteractionProviders', () => {
  it('mirrors Mol* 5.0 defaults when given DEFAULT_FOCUS_INTERACTION_TYPES', () => {
    const providers = buildFocusInteractionProviders(DEFAULT_FOCUS_INTERACTION_TYPES);
    expect(providers['hydrogen-bonds'].name).toBe('on');
    expect(providers['hydrogen-bonds'].params.distanceMax).toBe(3.5);
    expect(providers['halogen-bonds'].name).toBe('on');
    expect(providers['metal-coordination'].name).toBe('on');
    expect(providers['cation-pi'].name).toBe('on');
    expect(providers['pi-stacking'].name).toBe('on');
    expect(providers.hydrophobic.name).toBe('off');
    expect(providers.ionic.name).toBe('off');
    expect(providers['weak-hydrogen-bonds'].name).toBe('off');
  });

  it('enables hydrophobic, ionic, and weak-hydrogen-bonds with Mol* default cutoffs', () => {
    const providers = buildFocusInteractionProviders(FOCUS_INTERACTION_TYPES);
    for (const key of FOCUS_INTERACTION_TYPES) {
      expect(providers[key].name).toBe('on');
    }
    expect(providers.hydrophobic.params.distanceMax).toBe(4.0);
    expect(providers.ionic.params.distanceMax).toBe(5.0);
    expect(providers['weak-hydrogen-bonds'].params.distanceMax).toBe(3.5);
  });

  it('switches every provider off when given an empty list', () => {
    const providers = buildFocusInteractionProviders([]);
    for (const key of FOCUS_INTERACTION_TYPES) {
      expect(providers[key]).toEqual({ name: 'off', params: {} });
    }
  });

  it('normalizes, deduplicates, and orders interaction keys canonically', () => {
    expect(
      normalizeFocusInteractionTypes(['ionic', 'unknown-type', 'hydrogen-bonds', 'ionic', 42]),
    ).toEqual(['hydrogen-bonds', 'ionic']);
  });
});

describe('MolstarAdapter.setFocusInteractionTypes', () => {
  it('refreshes existing focus NCI cells with a fresh shallow type reference', async () => {
    const { adapter, plugin } = makeAdapterFixture();
    const fakeStructure: any = {
      currentPropertyData: {},
      inheritedPropertyData: {},
      customPropertyDescriptors: { assets: () => undefined },
    };
    fakeStructure.root = fakeStructure;
    addRecord(adapter, 'obj-1', [], { structure: fakeStructure });

    const originalType = { name: 'interactions', params: { sizeFactor: 0.2 } };
    const originalParams = { type: originalType, colorTheme: { name: 'interaction-type', params: {} } };
    const updatedCalls: Array<{ ref: string; params: any }> = [];
    let committed = 0;

    plugin.state.data.select = () => [
      {
        transform: {
          ref: 'nci-ref-1',
          params: originalParams,
        },
      },
    ];
    plugin.state.data.build = () => ({
      to: (ref: string) => ({
        update: (params: any) => {
          updatedCalls.push({ ref, params });
        },
      }),
      commit: async () => {
        committed += 1;
      },
    });

    adapter.setFocusInteractionTypes(['hydrogen-bonds', 'hydrophobic', 'ionic']);
    await (adapter as any).behaviorQueue;

    expect(committed).toBe(1);
    expect(updatedCalls).toHaveLength(1);
    expect(updatedCalls[0].ref).toBe('nci-ref-1');
    // Fresh `type` reference guarantees Mol*'s shallowEqual param check triggers an update.
    expect(updatedCalls[0].params.type).not.toBe(originalType);
    expect(updatedCalls[0].params.type).toEqual(originalType);
    expect(
      fakeStructure.currentPropertyData.molstar_computed_interactions.props.providers.hydrophobic
        .name,
    ).toBe('on');
    expect(
      fakeStructure.currentPropertyData.molstar_computed_interactions.props.providers.ionic.name,
    ).toBe('on');
    expect(
      fakeStructure.currentPropertyData.molstar_computed_interactions.props.providers['pi-stacking']
        .name,
    ).toBe('off');
  });
});

describe('Viewport focus interactions multi-select popover', () => {
  it('opens a multi-select menu with all 8 interaction types and keeps it open on toggle', () => {
    render(<Viewport />);
    const trigger = screen.getByTestId('focus-interactions');
    expect(trigger.getAttribute('aria-label')).toBe('Focus interactions (5/8)');

    fireEvent.click(trigger);

    const menu = screen.getByRole('menu', { name: 'Focus interactions' });
    const items = within(menu).getAllByRole('menuitemcheckbox');
    expect(items).toHaveLength(FOCUS_INTERACTION_TYPES.length);

    const hbond = menu.querySelector<HTMLButtonElement>('[data-focus-interaction="hydrogen-bonds"]')!;
    const hydrophobic = menu.querySelector<HTMLButtonElement>('[data-focus-interaction="hydrophobic"]')!;
    const ionic = menu.querySelector<HTMLButtonElement>('[data-focus-interaction="ionic"]')!;

    expect(hbond.getAttribute('aria-checked')).toBe('true');
    expect(hydrophobic.getAttribute('aria-checked')).toBe('false');
    expect(ionic.getAttribute('aria-checked')).toBe('false');

    // Enabling hydrophobic keeps the popover open for multi-select and preserves canonical order.
    fireEvent.click(hydrophobic);
    expect(mocks.api.setProfile).toHaveBeenCalledWith({
      focusInteractionTypes: [
        'hydrogen-bonds',
        'hydrophobic',
        'halogen-bonds',
        'metal-coordination',
        'cation-pi',
        'pi-stacking',
      ],
    });
    expect(screen.getByRole('menu', { name: 'Focus interactions' })).toBeTruthy();

    // Quick actions: All / None.
    fireEvent.click(within(menu).getByRole('button', { name: 'All' }));
    expect(mocks.api.setProfile).toHaveBeenLastCalledWith({
      focusInteractionTypes: [...FOCUS_INTERACTION_TYPES],
    });

    fireEvent.click(within(menu).getByRole('button', { name: 'None' }));
    expect(mocks.api.setProfile).toHaveBeenLastCalledWith({
      focusInteractionTypes: [],
    });
  });

  it('enables Default reset button when selection differs from Mol* defaults', () => {
    mocks.state.profile.focusInteractionTypes = ['hydrogen-bonds', 'hydrophobic', 'ionic'];
    render(<Viewport />);
    fireEvent.click(screen.getByTestId('focus-interactions'));

    const menu = screen.getByRole('menu', { name: 'Focus interactions' });
    const resetBtn = within(menu).getByRole('button', { name: 'Default' });
    expect((resetBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(resetBtn);
    expect(mocks.api.setProfile).toHaveBeenCalledWith({
      focusInteractionTypes: [...DEFAULT_FOCUS_INTERACTION_TYPES],
    });
  });
});
