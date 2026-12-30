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
    const atoms = [atom('A:1:GLY:CA', '1', 0, 0, 0), atom('A:1:GLY:CB', '1', 1.5, 0, 0)];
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
    // Pure stick junction provider: Mol* bond cylinders + junction spheres, never element-sphere.
    expect(defaultParams.type.params.visuals).toEqual(['intra-bond', 'inter-bond', 'stick-junction']);
    expect(defaultParams.type.params.visuals).not.toContain('element-sphere');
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
