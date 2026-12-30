import { describe, expect, it } from 'vitest';

import { PluginContext } from 'molstar/lib/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js';
import { StructureFocusRepresentation } from 'molstar/lib/mol-plugin/behavior/dynamic/selection/structure-focus-representation.js';
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { StateSelection } from 'molstar/lib/mol-state/index.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';

import { STICK_JUNCTION_REP_TYPE, ensureStickJunctionRepresentation } from '@/engine/stickJunction';
import { DEFAULT_STICK_RADIUS } from '@/domain/constants';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

function expectPureStickParams(params: any, radius: number): void {
  expect(params).toBeDefined();
  expect(params.type.name).toBe(STICK_JUNCTION_REP_TYPE);
  expect(params.sizeTheme.name).toBe('uniform');
  expect(params.sizeTheme.params.value).toBeCloseTo(radius, 10);
  expect(params.type.params.visuals).toEqual([
    'intra-bond',
    'inter-bond',
    STICK_JUNCTION_REP_TYPE,
    'stick-ball',
  ]);
  expect(params.type.params.visuals).not.toContain('element-sphere');
  expect(params.type.params.sizeFactor).toBe(1);
  expect(params.type.params.sizeAspectRatio).toBe(1);
  expect(params.type.params.multipleBonds).toBe('off');
  expect(params.type.params.aromaticBonds).toBe(false);
}

describe('pure Stick consistency across focus, X-ray peek and overlays', () => {
  it('syncFocusStickRepresentation configures both native focus target and surroundings via a recipe, preserving NCI/components', async () => {
    const { adapter, plugin, calls } = makeAdapterFixture();
    (adapter as any).stickRadius = 0.33;
    (adapter as any).syncFocusStickRepresentation();
    await (adapter as any).behaviorQueue;

    const entries = calls.updateBehavior.filter((c) => c.behavior === StructureFocusRepresentation);
    expect(entries).toHaveLength(1);
    expect(typeof entries[0]!.params).toBe('function');

    const draft = {
      expandRadius: 7,
      components: ['target', 'surroundings', 'interactions'],
      nciParams: { type: { name: 'interactions' }, marker: 'keep-me' },
      targetParams: { type: { name: 'ball-and-stick' } },
      surroundingsParams: { type: { name: 'ball-and-stick' } },
      ignoreHydrogens: false,
    };
    entries[0]!.params(draft);

    expect(draft.expandRadius).toBe(7);
    expect(draft.components).toEqual(['target', 'surroundings', 'interactions']);
    expect(draft.nciParams).toEqual({ type: { name: 'interactions' }, marker: 'keep-me' });
    expectPureStickParams(draft.targetParams, 0.33);
    expectPureStickParams(draft.surroundingsParams, 0.33);
    // Native focus excludes H-bonds/metal-coordination from covalent sticks (drawn by NCI instead).
    expect((draft.targetParams as any).type.params.excludeTypes).toEqual(['hydrogen-bond', 'metal-coordination']);
    expect((draft.surroundingsParams as any).type.params.excludeTypes).toEqual([
      'hydrogen-bond',
      'metal-coordination',
    ]);
    // Registry now knows stick-junction so Mol* can resolve it.
    expect(plugin.representation.structure.registry.get(STICK_JUNCTION_REP_TYPE).name).toBe(
      STICK_JUNCTION_REP_TYPE,
    );
  });

  it('project() re-syncs focus stick representation when stickRadius changes and refreshes active X-ray peek', async () => {
    const { adapter, plugin, calls } = makeAdapterFixture();
    (adapter as any).syncFocusLabelSuppression = () => {};
    (adapter as any).syncAdapterFieldOwnership = () => {};
    (adapter as any).applyViewSettings = () => {};
    (adapter as any).scheduleProjectionSync = () => {};
    (adapter as any).deleteRefs = async (refs: string[]) => { for (const r of refs) (plugin.state.data.cells as Map<string, any>).delete(r); };

    const atoms = [atom('A:1:GLY:CA', '1', 0, 0, 0), atom('A:1:GLY:CB', '1', 1.5, 0, 0)];
    addRecord(adapter, 'obj', atoms, { rootRef: 'ms/root/obj' });
    (adapter as any).bundleForStructure = () => ({ elements: [{ unit: {}, indices: {} }] });

    const baseProjection = {
      background: '#ffffff',
      lighting: 'classic',
      clipping: { enabled: false, mode: 'slab', near: 0.1, far: 1000 },
      objects: [],
      stickRadius: DEFAULT_STICK_RADIUS,
    };

    // Active X-ray before projection: default stickRadius 0.25.
    adapter.setXRay(new Map([['obj', new Set(['A:1:GLY:CA'])]]));
    await (adapter as any).xrayQueue;
    const xrayRepCells = () =>
      [...(plugin.state.data.cells as Map<string, any>).values()].filter(
        (c) => typeof c.transform?.ref === 'string' && c.transform.ref.endsWith('/rep'),
      );
    expect(xrayRepCells()).toHaveLength(1);
    expectPureStickParams(xrayRepCells()[0]!.transform.params, DEFAULT_STICK_RADIUS);

    // Unchanged stickRadius: no focus re-sync, no X-ray rebuild.
    adapter.project({ ...baseProjection } as any);
    await (adapter as any).behaviorQueue;
    expect(calls.updateBehavior.filter((c) => c.behavior === StructureFocusRepresentation)).toHaveLength(0);
    const beforeXrayRef = xrayRepCells()[0]!.transform.ref;

    // Changed stickRadius via projection: focus params + active X-ray both follow.
    adapter.project({ ...baseProjection, stickRadius: 0.5 } as any);
    await (adapter as any).behaviorQueue;
    await (adapter as any).xrayQueue;
    const entries = calls.updateBehavior.filter((c) => c.behavior === StructureFocusRepresentation);
    expect(entries).toHaveLength(1);
    const draft = {
      targetParams: { type: { name: 'ball-and-stick' } },
      surroundingsParams: { type: { name: 'ball-and-stick' } },
    };
    entries[0]!.params(draft);
    expectPureStickParams(draft.targetParams, 0.5);
    expectPureStickParams(draft.surroundingsParams, 0.5);

    expect(xrayRepCells()).toHaveLength(1);
    expect(xrayRepCells()[0]!.transform.ref).not.toBe(beforeXrayRef);
    expectPureStickParams(xrayRepCells()[0]!.transform.params, 0.5);
  });

  it('setXRay draws pure stick-junction at current stickRadius without element-sphere', async () => {
    const { adapter, plugin } = makeAdapterFixture();
    (adapter as any).stickRadius = 0.28;
    (adapter as any).deleteRefs = async (refs: string[]) => { for (const r of refs) (plugin.state.data.cells as Map<string, any>).delete(r); };
    addRecord(
      adapter,
      'obj',
      [atom('A:1:ALA:CA', '1', 0, 0, 0), atom('A:1:ALA:O', '1', 1.2, 0, 0)],
      { rootRef: 'ms/root/obj' },
    );
    (adapter as any).bundleForStructure = () => ({ elements: [{ unit: {}, indices: {} }] });

    adapter.setXRay(new Map([['obj', new Set(['A:1:ALA:O'])]]));
    await (adapter as any).xrayQueue;

    const repParams = [...(plugin.state.data.cells as Map<string, any>).values()]
      .map((c) => c.transform?.params)
      .filter((p) => p?.type?.name === STICK_JUNCTION_REP_TYPE);
    expect(repParams).toHaveLength(1);
    expectPureStickParams(repParams[0], 0.28);
    // X-ray peek keeps standard element-symbol colors like sticks/ball-and-stick.
    expect(repParams[0].colorTheme.name).toBe('element-symbol');

    // Clearing removes the cells cleanly.
    adapter.setXRay(null);
    await (adapter as any).xrayQueue;
    expect(
      [...(plugin.state.data.cells as Map<string, any>).values()].filter(
        (c) => c.transform?.params?.type?.name === STICK_JUNCTION_REP_TYPE,
      ),
    ).toHaveLength(0);
  });

  it('real Mol* state tree: updateBehavior(StructureFocusRepresentation, recipe) updates existing ball-and-stick Target/Surr cells to stick-junction in place with tags/refs preserved', async () => {
    const plugin = new PluginContext(DefaultPluginSpec());
    await plugin.init();
    try {
      ensureStickJunctionRepresentation(plugin);

      // Load a small C=O structure (carbonyl oxygen only has a double bond).
      const pdb = [
        'HETATM    1  C1  LIG A   1       0.000   0.000   0.000  1.00 20.00           C',
        'HETATM    2  O1  LIG A   1       1.230   0.000   0.000  1.00 20.00           O',
        'CONECT    1    2',
        'CONECT    2    1',
        'END',
      ].join('\n');
      const raw = await plugin.builders.data.rawData({ data: pdb, label: 'focus-stick' });
      const traj = await plugin.builders.structure.parseTrajectory(raw, 'pdb');
      const model = await plugin.builders.structure.createModel(traj);
      const sel = await plugin.builders.structure.createStructure(model);
      const structureRef = sel.ref;

      // Simulate Mol*'s default StructureFocusRepresentation output BEFORE our config:
      // Target and Surroundings cells tagged with the real focus tags, built as ball-and-stick.
      const defaultFocus = (StructureFocusRepresentation as any).createDefaultParams(undefined, plugin);
      expect(defaultFocus.targetParams.type.name).toBe('ball-and-stick');
      expect(defaultFocus.surroundingsParams.type.name).toBe('ball-and-stick');
      expect(defaultFocus.targetParams.sizeTheme.name).toBe('physical');

      const b0 = plugin.state.data.build();
      const targetRef = b0
        .to(structureRef)
        .apply(
          StateTransforms.Representation.StructureRepresentation3D as any,
          defaultFocus.targetParams,
          { tags: ['structure-focus-target-repr'] },
        ).ref;
      const surrRef = b0
        .to(structureRef)
        .apply(
          StateTransforms.Representation.StructureRepresentation3D as any,
          defaultFocus.surroundingsParams,
          { tags: ['structure-focus-surr-repr'] },
        ).ref;
      await b0.commit();

      const targetCellBefore = plugin.state.data.cells.get(targetRef)!;
      const surrCellBefore = plugin.state.data.cells.get(surrRef)!;
      expect(targetCellBefore.obj).toBeDefined();
      expect(surrCellBefore.obj).toBeDefined();

      // Apply the exact production recipe used by syncFocusStickRepresentation.
      ensureStickJunctionRepresentation(plugin);
      const makePureStick = (radius: number) =>
        createStructureRepresentationParams(plugin as any, undefined, {
          type: STICK_JUNCTION_REP_TYPE as any,
          size: 'uniform',
          sizeParams: { value: radius },
          typeParams: {
            visuals: ['intra-bond', 'inter-bond', STICK_JUNCTION_REP_TYPE, 'stick-ball'],
            sizeFactor: 1,
            sizeAspectRatio: 1,
            multipleBonds: 'off',
            aromaticBonds: false,
            excludeTypes: ['hydrogen-bond', 'metal-coordination'],
          },
        } as any);
      await plugin.state.updateBehavior(StructureFocusRepresentation as any, (p: any) => {
        p.targetParams = makePureStick(0.25);
        p.surroundingsParams = makePureStick(0.25);
      });

      // Behavior transform params are plain objects (not [state, patches] arrays).
      const behaviorTransform = plugin.state.behaviors.tree.transforms.get(
        StructureFocusRepresentation.id,
      ) as any;
      expect(behaviorTransform).toBeDefined();
      expect(Array.isArray(behaviorTransform.params)).toBe(false);
      expect(behaviorTransform.params.targetParams.type.name).toBe(STICK_JUNCTION_REP_TYPE);
      expect(behaviorTransform.params.surroundingsParams.type.name).toBe(STICK_JUNCTION_REP_TYPE);
      expect(Array.isArray(behaviorTransform.params.components)).toBe(true);
      expect(behaviorTransform.params.nciParams?.type?.name).toBe('interactions');

      // Both tagged repr cells updated IN PLACE (same ref, tags preserved) and switched type.
      const targetCellAfter = plugin.state.data.cells.get(targetRef)!;
      const surrCellAfter = plugin.state.data.cells.get(surrRef)!;
      expect(targetCellAfter).toBe(targetCellBefore);
      expect(surrCellAfter).toBe(surrCellBefore);
      expect(targetCellAfter.transform.params.type.name).toBe(STICK_JUNCTION_REP_TYPE);
      expect(surrCellAfter.transform.params.type.name).toBe(STICK_JUNCTION_REP_TYPE);
      expect(targetCellAfter.transform.tags).toContain('structure-focus-target-repr');
      expect(surrCellAfter.transform.tags).toContain('structure-focus-surr-repr');
      expect(targetCellAfter.transform.params.sizeTheme.name).toBe('uniform');
      expect(targetCellAfter.transform.params.sizeTheme.params.value).toBe(0.25);
      expect(surrCellAfter.transform.params.sizeTheme.params.value).toBe(0.25);
      expect(targetCellAfter.transform.params.type.params.multipleBonds).toBe('off');
      expect(targetCellAfter.transform.params.type.params.aromaticBonds).toBe(false);
      expect(targetCellAfter.transform.params.type.params.visuals).not.toContain('element-sphere');

      // Underlying multi-representation rebuilt cleanly: junction + cylinder visuals, no element-sphere.
      const repr = (targetCellAfter.obj!.data as any).repr;
      expect(repr.renderObjects.length).toBeGreaterThan(0);
      expect(repr.props.visuals).toEqual([
        'intra-bond',
        'inter-bond',
        STICK_JUNCTION_REP_TYPE,
        'stick-ball',
      ]);

      // And tag-based discovery (used by syncFocusOverpaint) still finds both cells.
      const foundTarget = StateSelection.findTagInSubtree(
        plugin.state.data.tree,
        structureRef,
        'structure-focus-target-repr' as any,
      );
      expect(foundTarget).toBe(targetRef);
    } finally {
      plugin.dispose();
    }
  });
});
