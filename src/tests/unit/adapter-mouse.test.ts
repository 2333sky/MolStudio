import { describe, expect, it } from 'vitest';
import { Bond } from 'molstar/lib/mol-model/structure.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { PluginBehaviors } from 'molstar/lib/mol-plugin/behavior.js';
import { Binding } from 'molstar/lib/mol-util/binding.js';
import { ButtonsType, ModifiersKeys } from 'molstar/lib/mol-util/input/input-observer.js';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

const primary = ButtonsType.Flag.Primary;
const secondary = ButtonsType.Flag.Secondary;
const auxiliary = ButtonsType.Flag.Auxilary;
const noModifiers = ModifiersKeys.create();

function makeCallbacks(overrides: Record<string, any> = {}) {
  return {
    onPointerMove: () => {},
    onPointerLeave: () => {},
    onClick: () => {},
    onHover: () => {},
    onContextMenu: () => {},
    onError: () => {},
    ...overrides,
  };
}

describe('MolstarAdapter mouse preset focus bindings', () => {
  it('Modern binds only plain Primary click to native focus and empty-click reset', () => {
    const { adapter } = makeAdapterFixture();
    const params = (adapter as any).focusBehaviorParams('modern', 'navigate');
    expect(params.minRadius).toBe(8);
    expect(params.extraRadius).toBe(4);
    expect(params.durationMs).toBe(250);

    const focus = params.bindings.clickCenterFocus;
    const reset = params.bindings.clickResetCameraOnEmpty;
    for (const binding of [focus, reset]) {
      expect(Binding.match(binding, primary, noModifiers)).toBe(true);
      expect(Binding.match(binding, primary, ModifiersKeys.create({ shift: true }))).toBe(false);
      expect(Binding.match(binding, primary, ModifiersKeys.create({ control: true }))).toBe(false);
      expect(Binding.match(binding, secondary, noModifiers)).toBe(false);
      expect(Binding.match(binding, auxiliary, noModifiers)).toBe(false);
    }
    expect(params.bindings.clickCenterFocusSelectMode).toEqual(Binding.Empty);
    expect(params.bindings.clickResetCameraOnEmptySelectMode).toEqual(Binding.Empty);
  });

  it('PyMOL and tool intent clear every native FocusLoci binding', () => {
    const { adapter } = makeAdapterFixture();
    const pymol = (adapter as any).focusBehaviorParams('pymol', 'navigate');
    const tool = (adapter as any).focusBehaviorParams('modern', 'tool');
    for (const params of [pymol, tool]) {
      expect(params.bindings.clickCenterFocus).toEqual(Binding.Empty);
      expect(params.bindings.clickCenterFocusSelectMode).toEqual(Binding.Empty);
      expect(params.bindings.clickResetCameraOnEmpty).toEqual(Binding.Empty);
      expect(params.bindings.clickResetCameraOnEmptySelectMode).toEqual(Binding.Empty);
    }
  });

  it('updates the registered FocusLoci behaviors and restores Modern after tool mode', async () => {
    const { adapter, calls } = makeAdapterFixture();

    adapter.setMousePreset('pymol');
    adapter.setPointerIntent('tool');
    adapter.setMousePreset('modern');
    await (adapter as any).behaviorQueue;

    // Each sync updates Camera.FocusLoci then Representation.FocusLoci.
    expect(calls.updateBehavior).toHaveLength(6);
    for (let i = 0; i < 6; i += 2) {
      expect(calls.updateBehavior[i].behavior).toBe(PluginBehaviors.Camera.FocusLoci);
      expect(calls.updateBehavior[i + 1].behavior).toBe(PluginBehaviors.Representation.FocusLoci);
      expect(calls.updateBehavior[i].params.bindings.clickCenterFocus).toEqual(Binding.Empty);
      expect(calls.updateBehavior[i + 1].params.bindings.clickFocus).toEqual(Binding.Empty);
    }
    // PyMOL/tool modes also clear any lingering native focus representation.
    expect(calls.focusClears).toBe(3);

    adapter.setPointerIntent('navigate');
    await (adapter as any).behaviorQueue;
    expect(
      Binding.match(calls.updateBehavior[6].params.bindings.clickCenterFocus, primary, noModifiers),
    ).toBe(true);
    expect(
      Binding.match(calls.updateBehavior[6].params.bindings.clickResetCameraOnEmpty, primary, noModifiers),
    ).toBe(true);
    expect(
      Binding.match(calls.updateBehavior[7].params.bindings.clickFocus, primary, noModifiers),
    ).toBe(true);
    expect(calls.focusClears).toBe(3);
  });

  it('reports behavior update failures without throwing', async () => {
    const { adapter, plugin } = makeAdapterFixture();
    const errors: string[] = [];
    (adapter as any).callbacks = makeCallbacks({ onError: (message: string) => errors.push(message) });
    plugin.state.updateBehavior = async () => {
      throw new Error('update failed');
    };
    adapter.setMousePreset('pymol');
    await (adapter as any).behaviorQueue;
    expect(errors.some((message) => message.includes('Failed to configure mouse preset'))).toBe(true);
  });
});

describe('MolstarAdapter interaction mapping', () => {
  it('maps Mol* click page coordinates, buttons and modifiers to DOM semantics', () => {
    const { adapter } = makeAdapterFixture();
    const hit = {
      objectId: 'obj',
      key: 'A:1:GLY:CA',
      cssX: 50,
      cssY: 60,
      atomX: 50,
      atomY: 60,
      depth: 0,
    };
    (adapter as any).hitFromLoci = () => hit;

    const info = (adapter as any).interactionPointer({
      page: [30, 40],
      button: primary,
      modifiers: { shift: true, control: true, alt: true, meta: true },
      current: { loci: { kind: 'empty-loci' } },
    });
    expect(info).toEqual({
      cssX: 50,
      cssY: 40 + 20,
      clientX: 130,
      clientY: 90,
      button: 0,
      shiftKey: true,
      ctrlKey: true,
      altKey: true,
      metaKey: true,
      hit,
    });

    const secondaryInfo = (adapter as any).interactionPointer({
      page: [1, 2],
      button: secondary,
      modifiers: {},
    });
    expect(secondaryInfo.button).toBe(2);
    const auxiliaryInfo = (adapter as any).interactionPointer({
      page: [1, 2],
      button: auxiliary,
      modifiers: {},
    });
    expect(auxiliaryInfo.button).toBe(1);
    expect((adapter as any).interactionPointer({ button: primary, modifiers: {} })).toBeUndefined();
  });

  it('Modern navigate click forwards to the session; native behaviors own focus and marks', () => {
    const { adapter, calls } = makeAdapterFixture();
    const clicked: any[] = [];
    (adapter as any).callbacks = makeCallbacks({ onClick: (info: any) => clicked.push(info) });
    (adapter as any).hitFromLoci = () => undefined;

    const current = { loci: { kind: 'empty-loci' } };
    (adapter as any).handleMolstarClick({
      page: [10, 20],
      button: primary,
      modifiers: {},
      current,
    });
    (adapter as any).handleMolstarClick({
      page: [10, 20],
      button: primary,
      modifiers: {},
      current: { loci: { kind: 'empty-loci' } },
    });
    // No legacy highlight-only path: the persistent mark comes from the
    // native SelectLoci behavior driven by setSelection.
    expect(calls.highlightOnly).toHaveLength(0);
    expect(calls.clearHighlights).toBe(0);
    expect(clicked).toHaveLength(2);
  });

  it('pushes the domain selection through the native lociSelects manager', () => {
    const { adapter, calls } = makeAdapterFixture();
    // Unknown objects are skipped, but the previous selection is always cleared.
    adapter.setSelection(new Map([['missing', new Set(['A:1:GLY:CA'])]]));
    expect(calls.deselectAll).toBe(1);
    expect(calls.selects).toHaveLength(0);

    adapter.setSelection(null);
    expect(calls.deselectAll).toBe(2);
    expect(calls.selects).toHaveLength(0);
  });

  it('marks exact domain loci without applying Mol* default residue granularity again', () => {
    const { adapter, plugin } = makeAdapterFixture();
    const key = 'A:1:GLY:CA';
    const structure = {};
    addRecord(adapter, 'obj', [atom(key, '1', 0, 0, 0)], { structure });
    const loci = {
      kind: 'element-loci',
      structure,
      elements: [{ unit: {}, indices: OrderedSet.ofSortedArray([0]) }],
    };
    (adapter as any).lociForStructure = () => loci;
    const selected: { entry: any; applyGranularity: boolean }[] = [];
    plugin.managers.interactivity.lociSelects.select = (entry: any, applyGranularity = true) => {
      selected.push({ entry, applyGranularity });
    };
    adapter.setSelection(new Map([['obj', new Set([key])]]));
    expect(selected).toEqual([{ entry: { loci }, applyGranularity: false }]);
  });

  it('syncs Mol* interactivity granularity to element in Pick Atom mode and suppresses whole-residue cartoon tint', () => {
    const { adapter, plugin } = makeAdapterFixture();
    const granularities: string[] = [];
    (plugin.managers.interactivity as any).setProps = (p: { granularity?: string }) => {
      if (p.granularity) granularities.push(p.granularity);
    };
    adapter.setPointerIntent('tool');
    adapter.setPickGranularity('atom');
    adapter.setPickGranularity('chain');
    adapter.setPickGranularity('object');
    adapter.setPointerIntent('navigate');
    expect(granularities).toEqual(['residue', 'element', 'chain', 'structure', 'residue']);

    // Partial-residue selection on a cartoon-only object is represented by the
    // subtle 0.25 Å dot without lighting up the whole residue's cartoon ribbon.
    const structure = {};
    const ca = atom('A:1:ALA:CA', '1', 0, 0, 0);
    const cb = atom('A:1:ALA:CB', '1', 1, 0, 0);
    addRecord(adapter, 'obj', [ca, cb], { structure });
    (adapter as any).latestProjection = {
      objects: [
        {
          objectId: 'obj',
          visible: true,
          masks: {
            cartoon: new Set([ca.key, cb.key]),
            sticks: new Set(),
            spheres: new Set(),
            lines: new Set(),
            surface: new Set(),
            ribbon: new Set(),
            labels: new Set(),
            dots: new Set(),
            mesh: new Set(),
          },
        },
      ],
    };
    const selected: any[] = [];
    plugin.managers.interactivity.lociSelects.select = (entry: any) => selected.push(entry);
    adapter.setSelection(new Map([['obj', new Set([ca.key])]]));
    expect(selected).toHaveLength(0);
  });

  it('does not run Modern highlight for PyMOL, tool intent, modifier keys, or non-primary buttons', () => {
    const { adapter, calls } = makeAdapterFixture();
    const clicked: any[] = [];
    (adapter as any).callbacks = makeCallbacks({ onClick: (info: any) => clicked.push(info) });
    (adapter as any).hitFromLoci = () => undefined;
    const current = { loci: { kind: 'empty-loci' } };
    const base = { page: [10, 20], modifiers: {}, current };

    adapter.setMousePreset('pymol');
    (adapter as any).handleMolstarClick({ ...base, button: primary });
    adapter.setMousePreset('modern');
    adapter.setPointerIntent('tool');
    (adapter as any).handleMolstarClick({ ...base, button: primary });
    adapter.setPointerIntent('navigate');
    (adapter as any).handleMolstarClick({ ...base, button: secondary });
    (adapter as any).handleMolstarClick({ ...base, button: primary, modifiers: { shift: true } });
    (adapter as any).handleMolstarClick({ ...base, button: primary, modifiers: { control: true } });

    expect(calls.highlightOnly).toHaveLength(0);
    expect(calls.clearHighlights).toBe(0);
    expect(clicked).toHaveLength(5);
  });

  it('forwards hover events to the hover callback', () => {
    const { adapter } = makeAdapterFixture();
    const hovered: any[] = [];
    (adapter as any).callbacks = makeCallbacks({ onHover: (info: any) => hovered.push(info) });
    (adapter as any).hitFromLoci = () => undefined;
    (adapter as any).handleMolstarHover({ page: [2, 3], button: primary, modifiers: {} });
    expect(hovered).toHaveLength(1);
    expect(hovered[0].cssX).toBe(22);
    expect(hovered[0].cssY).toBe(23);
    (adapter as any).handleMolstarClick({ page: [2, 3], button: primary, modifiers: {} });
    expect(hovered).toHaveLength(1);
  });

  it('maps structure-element loci to the nearest atom of the hit unit', () => {
    const { adapter } = makeAdapterFixture();
    const unit = { id: 'unit-1' };
    const keys = ['A:1:GLY:N', 'A:1:GLY:CA', 'A:1:GLY:C'];
    addRecord(adapter, 'obj', [atom(keys[0], '1', 25, 0, 0), atom(keys[1], '1', 10, 0, 0), atom(keys[2], '1', 11, 0, 0)], {
      atomsByUnit: new Map([[unit, keys]]),
    });
    (adapter as any).projectPoint = (x: number, y: number) => ({ x, y, depth: 0 });
    const loci = {
      kind: 'element-loci',
      structure: {},
      elements: [{ unit, indices: OrderedSet.ofSortedArray([0, 1, 2]) }],
    };

    const hit = (adapter as any).hitFromLoci(loci, 12, 0);
    expect(hit.objectId).toBe('obj');
    expect(hit.key).toBe('A:1:GLY:C');
    expect(hit.atomX).toBe(11);
    expect(hit.atomY).toBe(0);

    expect((adapter as any).hitFromLoci({ kind: 'empty-loci' }, 12, 0)).toBeUndefined();

    (adapter as any).objectVisible.set('obj', false);
    expect((adapter as any).hitFromLoci(loci, 12, 0)).toBeUndefined();
  });

  it('identifies context-menu hits through Mol* canvas picking', () => {
    const { adapter, canvas } = makeAdapterFixture();
    // Mol* Canvas3D.identify returns a PickData ({ id, position }); getLoci
    // takes the PickingId, not the PickData wrapper.
    canvas.identifyResult = { id: { objectId: 7 }, position: [0, 0, 0] };
    canvas.lociResult = { loci: { kind: 'every-loci' } };
    const hit = { objectId: 'obj', key: 'k', cssX: 50, cssY: 60, atomX: 50, atomY: 60, depth: 0 };
    let seenLoci: any;
    (adapter as any).hitFromLoci = (loci: any) => {
      seenLoci = loci;
      return hit;
    };

    expect((adapter as any).identifyHit(130, 90, 50, 60)).toBe(hit);
    expect(canvas.identifyCalls).toEqual([[30, 40]]);
    expect(canvas.lociCalls).toEqual([{ objectId: 7 }]);
    expect(seenLoci).toEqual({ kind: 'every-loci' });

    canvas.identifyResult = undefined;
    expect((adapter as any).identifyHit(130, 90, 50, 60)).toBeUndefined();
  });

  it('normalizes native bond loci and resolves the closest visible endpoint', () => {
    const { adapter } = makeAdapterFixture();
    const unit = { id: 1 };
    const keys = ['A:1:GLY:CA', 'A:2:ALA:N'];
    const structure = { unitMap: new Map([[unit.id, unit]]) };
    addRecord(adapter, 'obj', [atom(keys[0], '1', 10, 0, 0), atom(keys[1], '2', 20, 0, 0)], {
      atomsByUnit: new Map([[unit, keys]]),
    });
    (adapter as any).projectPoint = (x: number, y: number) => ({ x, y, depth: 0 });
    const loci = Bond.Loci(structure as any, [
      Bond.Location(structure as any, unit as any, 0 as any, structure as any, unit as any, 1 as any),
    ]);
    const clicked: any[] = [];
    (adapter as any).callbacks = makeCallbacks({ onClick: (info: any) => clicked.push(info) });
    // Fixture canvas offset is 20 CSS pixels, so pageX=-1 resolves to x=19.
    (adapter as any).handleMolstarClick({
      page: [-1, -20], button: primary, modifiers: {}, current: { loci },
    });
    expect(clicked).toHaveLength(1);
    expect(clicked[0].hit.key).toBe(keys[1]);
  });

  it('does not turn an unsupported nonempty native locus into a deselecting blank click', () => {
    const { adapter } = makeAdapterFixture();
    const clicked: any[] = [];
    (adapter as any).callbacks = makeCallbacks({ onClick: (info: any) => clicked.push(info) });
    const event = { page: [10, 20], button: primary, modifiers: {} };
    (adapter as any).handleMolstarClick({ ...event, current: { loci: { kind: 'every-loci' } } });
    expect(clicked).toHaveLength(0);
    (adapter as any).handleMolstarClick({ ...event, current: { loci: { kind: 'empty-loci' } } });
    expect(clicked).toHaveLength(1);
    expect(clicked[0].hit).toBeUndefined();
  });

  it('uses the native auxiliary click to centre on the picked atom in both presets', () => {
    const { adapter } = makeAdapterFixture();
    const centered: number[][] = [];
    const clicked: any[] = [];
    (adapter as any).callbacks = makeCallbacks({ onClick: (info: any) => clicked.push(info) });
    (adapter as any).hitFromLoci = () => ({ objectId: 'obj', key: 'A:1:GLY:CA' });
    addRecord(adapter, 'obj', [atom('A:1:GLY:CA', '1', 4, 5, 6)]);
    (adapter as any).centerCameraOn = (point: number[]) => centered.push(point);
    const event = { page: [10, 20], button: auxiliary, modifiers: {}, current: { loci: { kind: 'empty-loci' } } };
    (adapter as any).handleMolstarClick(event);
    adapter.setMousePreset('pymol');
    (adapter as any).handleMolstarClick(event);
    expect(centered).toEqual([
      [4, 5, 6],
      [4, 5, 6],
    ]);
    expect(clicked).toHaveLength(2);
    expect(clicked[0].button).toBe(1);
  });
});
