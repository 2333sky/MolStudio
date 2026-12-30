import { describe, expect, it } from 'vitest';
import { UniformSizeTheme } from 'molstar/lib/mol-theme/size/uniform';
import { DEFAULT_STICK_RADIUS } from '@/domain/constants';
import { StudioSession } from '@/stores/session';
import { parseProjectJson } from '@/persistence/project';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { BallAndStickRepresentationProvider } from 'molstar/lib/mol-repr/structure/representation/ball-and-stick.js';
import { STICK_JUNCTION_REP_TYPE } from '@/engine/stickJunction';
import type { ViewerProjectionObject } from '@/engine/types';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

const PDB = [
  'HEADER    STICK TEST',
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1       1.500   0.000   0.000  1.00 20.00           C',
  'ATOM      3  C   ALA A   1       2.500   0.000   0.000  1.00 20.00           C',
  'END',
].join('\n');

describe('PyMOL stick_radius alignment (SettingInfo.h:105, :365)', () => {
  it('defaults stick_radius to 0.25 Å and resets set/unset to 0.25', async () => {
    expect(DEFAULT_STICK_RADIUS).toBe(0.25);
    const session = new StudioSession();
    expect(session.getView().stickRadius).toBe(0.25);

    await session.openPdbText(PDB, 's');
    expect((await session.executeCommand('set stick_radius, 0.4')).status).toBe('ok');
    expect(session.getView().stickRadius).toBe(0.4);
    expect((await session.executeCommand('unset stick_radius')).status).toBe('ok');
    expect(session.getView().stickRadius).toBe(0.25);

    // Domain projection carries stickRadius into the viewer projection (derive.ts).
    const proj = (session as any).domain;
    expect(proj.stickRadius).toBe(0.25);
  });

  it('falls back to 0.25 when legacy project JSON omits stickRadius on root or scenes', () => {
    const raw = {
      format: 'molstudio-project',
      schemaVersion: 1,
      appVersion: '0.1.0',
      savedAt: '2026-01-01T00:00:00.000Z',
      projectName: 'legacy-sticks',
      lighting: { preset: 'classic', background: '#ffffff' },
      profile: { mousePreset: 'modern' },
      objects: [
        {
          id: 'obj1',
          name: 'test.pdb',
          format: 'pdb',
          sourceText: PDB,
          revision: 1,
          visible: true,
          masks: {},
          colors: {},
          labels: {},
        },
      ],
      currentSelection: [],
      selections: [],
      measurements: [],
      results: [],
      overlays: [],
      customColors: {},
      counters: { measurement: 0, result: 0, overlay: 0, selection: 0 },
      activeResultId: null,
      scenes: [
        {
          id: 'sc1',
          name: 'sc1',
          createdAt: '2026-01-01T00:00:00.000Z',
          camera: null,
          cameraMode: 'perspective',
          clipping: { enabled: false, mode: 'slab', near: 0.1, far: 1000 },
          lighting: { preset: 'classic', background: '#ffffff' },
          objects: {},
        },
      ],
    };
    const parsed = parseProjectJson(JSON.stringify(raw));
    expect(parsed.stickRadius).toBe(0.25);
    expect(parsed.scenes?.[0]?.stickRadius).toBe(0.25);
  });

  it('builds Mol* sticks with bond-only visuals and uniform stickRadius cylinder radius', async () => {
    const fixture = makeAdapterFixture();
    const { adapter, plugin } = fixture;
    const atoms = [
      { ...atom('A:1:GLY:CA', '1', 0, 0, 0), isPolymer: true, isOrganic: false, isSolvent: false },
      { ...atom('A:1:GLY:CB', '1', 1.5, 0, 0), isPolymer: true, isOrganic: false, isSolvent: false },
    ];
    addRecord(adapter, 'obj', atoms, { rootRef: 'ms/root/obj' });
    const record = (adapter as any).records.get('obj');

    // Isolate representation parameter assembly from bundle/loci construction.
    (adapter as any).bundleForStructure = () => ({ elements: [] });
    (adapter as any).colorLayers = () => [];

    const obj = {
      objectId: 'obj',
      name: 'obj',
      visible: true,
      masks: { sticks: new Set(atoms.map((a) => a.key)) },
      colors: new Map(),
      labels: new Map(),
    } as unknown as ViewerProjectionObject;

    const buildSticksParams = async () => {
      (plugin.state.data.cells as Map<string, any>).clear();
      await (adapter as any).rebuildKind(obj, record, 'sticks');
      const cells = [...(plugin.state.data.cells as Map<string, any>).values()];
      const repCell = cells.find((c) => c.transform?.params?.type?.name === STICK_JUNCTION_REP_TYPE);
      expect(repCell).toBeDefined();
      return repCell.transform.params;
    };

    const defaultParams = await buildSticksParams();
    // Pure stick junction provider: Mol* bond cylinders + junction spheres, never element-sphere or vdW stick-ball.
    expect(defaultParams.type.params.visuals).toEqual([
      'intra-bond',
      'inter-bond',
      'stick-junction',
    ]);
    expect(defaultParams.type.params.visuals).not.toContain('element-sphere');
    expect(defaultParams.type.params.visuals).not.toContain('stick-ball');
    expect(defaultParams.type.params.multipleBonds).toBe('off');
    expect(defaultParams.type.params.aromaticBonds).toBe(false);
    // Built-in Mol* ball-and-stick (explicit ball-and-stick users) is untouched.
    expect(BallAndStickRepresentationProvider.name).toBe('ball-and-stick');
    expect(BallAndStickRepresentationProvider.defaultValues.visuals).toEqual([
      'element-sphere',
      'intra-bond',
      'inter-bond',
    ]);
    expect(defaultParams.type.params.visuals).not.toContain('element-sphere');
    expect(defaultParams.type.params.sizeFactor).toBe(1);
    expect(defaultParams.type.params.sizeAspectRatio).toBe(1);
    expect(defaultParams.sizeTheme.name).toBe('uniform');
    expect(defaultParams.sizeTheme.params.value).toBe(0.25);

    // Mol* cylinder radius formula (bond-intra-unit-cylinder.js):
    // radius = theme.size.size(loc) * sizeFactor * sizeAspectRatio.
    const theme = UniformSizeTheme(undefined as any, defaultParams.sizeTheme.params);
    const molstarRadius =
      theme.size({} as any) *
      defaultParams.type.params.sizeFactor *
      defaultParams.type.params.sizeAspectRatio;
    expect(molstarRadius).toBeCloseTo(0.25, 10);

    // Changing stick_radius updates the uniform sizeTheme value (rebuilt via maskSignature).
    (adapter as any).stickRadius = 0.5;
    const resized = await buildSticksParams();
    expect(resized.sizeTheme.params.value).toBe(0.5);
    expect(resized.type.params.sizeFactor).toBe(1);
    expect(resized.type.params.sizeAspectRatio).toBe(1);
  });
});

describe('domain sticks split: pure sticks for polymer/organic and Mol* native ball-and-stick for water/ions', () => {
  const ALA = 'A:1:ALA:CA';
  const LIG = 'B:1:LIG:C1';
  const HOH = 'B:2:HOH:O';
  const ZN = 'B:3:ZN:ZN';

  function setup() {
    const fixture = makeAdapterFixture();
    const { adapter, plugin, deleted } = fixture;
    const atoms = [
      { ...atom(ALA, '1', 0, 0, 0), chain: 'A', resn: 'ALA', name: 'CA', isPolymer: true, isOrganic: false, isSolvent: false },
      { ...atom(LIG, '1', 3, 0, 0), chain: 'B', resn: 'LIG', name: 'C1', isPolymer: false, isOrganic: true, isSolvent: false },
      { ...atom(HOH, '2', 6, 0, 0), chain: 'B', resn: 'HOH', name: 'O', isPolymer: false, isOrganic: false, isSolvent: true },
      { ...atom(ZN, '3', 9, 0, 0), chain: 'B', resn: 'ZN', name: 'ZN', isPolymer: false, isOrganic: false, isSolvent: false },
    ];
    addRecord(adapter, 'obj', atoms, { rootRef: 'ms/root/obj' });
    const record = (adapter as any).records.get('obj');

    const bundleCalls: string[][] = [];
    (adapter as any).bundleForStructure = (_s: unknown, keys: Set<string>) => {
      bundleCalls.push([...keys].sort());
      return { elements: [{ unit: {}, indices: {} }] };
    };
    let colorLayerFn: (restrict: Set<string> | null, kind: string) => any[] = () => [];
    const colorCalls: Array<{ kind: string; restrict: string[] | null }> = [];
    (adapter as any).colorLayers = (
      _s: unknown,
      _c: unknown,
      restrict: Set<string> | null,
      kind: string,
    ) => {
      colorCalls.push({ kind, restrict: restrict ? [...restrict].sort() : null });
      return colorLayerFn(restrict, kind);
    };

    const makeObj = (sticks: string[], spheres: string[]) =>
      ({
        objectId: 'obj',
        name: 'obj',
        visible: true,
        masks: { sticks: new Set(sticks), spheres: new Set(spheres) },
        colors: new Map(),
        labels: new Map(),
        repColors: new Map(),
      }) as unknown as ViewerProjectionObject;

    return {
      adapter,
      plugin,
      record,
      deleted,
      bundleCalls,
      colorCalls,
      makeObj,
      setColorLayerFn: (fn: (restrict: Set<string> | null, kind: string) => any[]) => {
        colorLayerFn = fn;
      },
    };
  }

  it('partitions sticks into main/water/ion and excludes only non-stick keys shared with spheres', () => {
    const { adapter, record, makeObj } = setup();

    // Default-style state: everything in sticks, nothing in spheres.
    const allSticks = makeObj([ALA, LIG, HOH, ZN], []);
    const parts = (adapter as any).sticksParts(allSticks, record);
    expect([...parts.main].sort()).toEqual([ALA, LIG].sort());
    expect([...parts.water]).toEqual([HOH]);
    expect([...parts.ion]).toEqual([ZN]);
    expect((adapter as any).sticksSpheresOverlap(allSticks, record).size).toBe(0);

    // Explicit `show spheres, solvent and resn ZN`: overlapping water/ion keys are drawn
    // by `spheres` (`spacefill`), so they are excluded from the ball-and-stick bundles.
    const obj = makeObj([ALA, LIG, HOH, ZN], [HOH, ZN]);
    expect(obj.masks.sticks.size).toBe(4);
    expect([...(adapter as any).sticksSpheresOverlap(obj, record)].sort()).toEqual([HOH, ZN].sort());
    const overlapParts = (adapter as any).sticksParts(obj, record);
    expect([...overlapParts.main].sort()).toEqual([ALA, LIG].sort());
    expect(overlapParts.water.size).toBe(0);
    expect(overlapParts.ion.size).toBe(0);

    // Polymer and organic stick atoms are NEVER excluded from pure sticks even in spheres.
    const bothStick = makeObj([ALA, LIG, HOH], [ALA, LIG, HOH]);
    expect([...(adapter as any).sticksSpheresOverlap(bothStick, record)]).toEqual([HOH]);
    const bothParts = (adapter as any).sticksParts(bothStick, record);
    expect([...bothParts.main].sort()).toEqual([ALA, LIG].sort());
    expect(bothParts.water.size).toBe(0);

    // After `hide spheres` on water only, water returns to `water` ball-and-stick while Zn stays in spheres.
    const waterOnlyInSticks = makeObj([ALA, LIG, HOH, ZN], [ZN]);
    const handBack = (adapter as any).sticksParts(waterOnlyInSticks, record);
    expect([...handBack.main].sort()).toEqual([ALA, LIG].sort());
    expect([...handBack.water]).toEqual([HOH]);
    expect(handBack.ion.size).toBe(0);

    // Overlap membership (not just masks.sticks) is part of maskSignature so changing
    // `spheres` rebuilds sticks and hands atoms between spacefill and ball-and-stick.
    const sigA = (adapter as any).maskSignature(obj, 'sticks', record);
    const sigB = (adapter as any).maskSignature(waterOnlyInSticks, 'sticks', record);
    expect(sigA).not.toBe(sigB);
    expect((adapter as any).maskSignature(obj, 'sticks')).not.toContain(':b');
    expect((adapter as any).maskSignature(obj, 'spheres', record)).toBe(
      (adapter as any).maskSignature(obj, 'spheres'),
    );
  });

  it('rebuildKind builds pure stick-junction for main and native Mol* ball-and-stick for water (alpha 0.6) and ions (alpha 1)', async () => {
    const { adapter, plugin, record, bundleCalls, colorCalls, makeObj } = setup();
    const cells = plugin.state.data.cells as Map<string, any>;

    const refs = await (adapter as any).rebuildKind(makeObj([ALA, LIG, HOH, ZN], []), record, 'sticks');
    expect(refs).toEqual(
      expect.arrayContaining([
        'ms/proj/obj/sticks/comp',
        'ms/proj/obj/sticks/rep',
        'ms/proj/obj/sticks-water/comp',
        'ms/proj/obj/sticks-water/rep',
        'ms/proj/obj/sticks-ion/comp',
        'ms/proj/obj/sticks-ion/rep',
      ]),
    );
    expect(bundleCalls).toEqual([[ALA, LIG].sort(), [HOH], [ZN]]);
    for (const c of colorCalls) {
      expect(['sticks']).toContain(c.kind);
      expect([[ALA, LIG].sort(), [HOH], [ZN]]).toContainEqual(c.restrict);
    }

    const mainParams = cells.get('ms/proj/obj/sticks/rep')!.transform.params;
    expect(mainParams.type.name).toBe(STICK_JUNCTION_REP_TYPE);
    expect(mainParams.type.params.visuals).toEqual(['intra-bond', 'inter-bond', 'stick-junction']);
    expect(mainParams.type.params.sizeFactor).toBe(1);
    expect(mainParams.type.params.sizeAspectRatio).toBe(1);
    expect(mainParams.sizeTheme.name).toBe('uniform');

    const waterParams = cells.get('ms/proj/obj/sticks-water/rep')!.transform.params;
    expect(waterParams.type.name).toBe('ball-and-stick');
    expect(waterParams.type.params.alpha).toBeCloseTo(0.6, 10);
    expect(waterParams.type.params.sizeFactor).toBeCloseTo(0.15, 10);
    expect(waterParams.type.params.sizeAspectRatio).toBeCloseTo(2 / 3, 10);
    expect(waterParams.type.params.visuals).toEqual(['element-sphere', 'intra-bond', 'inter-bond']);
    expect(waterParams.type.params.metalCoordination).toBe('dashed');
    expect(waterParams.sizeTheme.name).toBe('physical');
    expect(waterParams.colorTheme.name).toBe('element-symbol');
    expect(waterParams.colorTheme.params.carbonColor.name).toBe('element-symbol');

    const ionParams = cells.get('ms/proj/obj/sticks-ion/rep')!.transform.params;
    expect(ionParams.type.name).toBe('ball-and-stick');
    expect(ionParams.type.params.alpha).toBe(1);
    expect(ionParams.type.params.sizeFactor).toBeCloseTo(0.15, 10);
    expect(ionParams.type.params.visuals).toEqual(['element-sphere', 'intra-bond', 'inter-bond']);
    expect(ionParams.sizeTheme.name).toBe('physical');
  });

  it('skips water/ion sub-bundles fully covered by spheres, and skips all-empty sticks', async () => {
    const { adapter, plugin, record, bundleCalls, makeObj } = setup();
    const cells = plugin.state.data.cells as Map<string, any>;

    const refs = await (adapter as any).rebuildKind(
      makeObj([ALA, LIG, HOH, ZN], [HOH, ZN]),
      record,
      'sticks',
    );
    expect(refs.sort()).toEqual(['ms/proj/obj/sticks/comp', 'ms/proj/obj/sticks/rep']);
    expect(bundleCalls).toEqual([[ALA, LIG].sort()]);
    expect(cells.has('ms/proj/obj/sticks-water/rep')).toBe(false);
    expect(cells.has('ms/proj/obj/sticks-ion/rep')).toBe(false);

    cells.clear();
    bundleCalls.length = 0;
    const emptyRefs = await (adapter as any).rebuildKind(makeObj([HOH, ZN], [HOH, ZN]), record, 'sticks');
    expect(emptyRefs).toEqual([]);
    expect(bundleCalls).toEqual([]);
    expect(cells.size).toBe(0);
  });

  it('updateOverpaint reconciles per-sub-rep overpaint cells in place and deletes stale ones', async () => {
    const { adapter, plugin, record, deleted, makeObj, setColorLayerFn } = setup();
    const cells = plugin.state.data.cells as Map<string, any>;

    setColorLayerFn(() => [{ color: 0xff0000 }]);
    const refs = await (adapter as any).rebuildKind(makeObj([ALA, LIG, HOH, ZN], []), record, 'sticks');
    const kindNodes = {
      refs,
      signature: '',
      colorSignature: 'c1',
      overpaintRef: 'ms/proj/obj/sticks/overpaint',
    };
    const waterOver = 'ms/proj/obj/sticks-water/overpaint';
    const ionOver = 'ms/proj/obj/sticks-ion/overpaint';
    const mainOver = 'ms/proj/obj/sticks/overpaint';
    expect(cells.has(mainOver)).toBe(true);
    expect(cells.has(waterOver)).toBe(true);
    expect(cells.has(ionOver)).toBe(true);

    // Next color state: no main overpaint, keep water overpaint, add a different layer to ion overpaint.
    const waterLayers = [{ color: 0x00ff00 }];
    const ionLayers = [{ color: 0x0000ff }];
    setColorLayerFn((restrict) => {
      if (!restrict) return [];
      if (restrict.has(HOH)) return waterLayers;
      if (restrict.has(ZN)) return ionLayers;
      return [];
    });

    await (adapter as any).updateOverpaint(makeObj([ALA, LIG, HOH, ZN], []), record, 'sticks', kindNodes);

    expect(cells.has(mainOver)).toBe(false);
    expect(deleted).toContain(mainOver);
    expect(kindNodes.refs).not.toContain(mainOver);
    expect(cells.get(waterOver)!.transform.params.layers).toEqual(waterLayers);
    expect(cells.get(ionOver)!.transform.params.layers).toEqual(ionLayers);
    expect(kindNodes.refs).toContain(waterOver);
    expect(kindNodes.refs).toContain(ionOver);
    expect(kindNodes.refs).toContain('ms/proj/obj/sticks/rep');
    expect(kindNodes.refs).toContain('ms/proj/obj/sticks-water/rep');
    expect(kindNodes.refs).toContain('ms/proj/obj/sticks-ion/rep');
  });
});
