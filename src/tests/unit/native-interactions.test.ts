import { describe, expect, it } from 'vitest';
import { InteractionsProvider } from 'molstar/lib/mol-model-props/computed/interactions.js';
import { StateTransforms } from 'molstar/lib/mol-plugin-state/transforms.js';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import type {
  ViewerAtomHit,
  ViewerCallbacks,
  ViewerFindAtomRequest,
  ViewerFocusOptions,
  ViewerFoundAtom,
  ViewerLoadParams,
  ViewerLoadedObject,
  ViewerPointerInfo,
  ViewerPort,
  ViewerProjection,
} from '@/engine/types';
import type { AtomRecord } from '@/domain/atoms';
import { parsePdbRawAtomsFallback } from '@/domain/pdb';
import { StudioSession } from '@/stores/session';
import { addRecord, makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Native interactions rendering (Mol*'s own InteractionsRepresentationProvider)
// and the Measure picking defaults.
// ---------------------------------------------------------------------------

interface Applied {
  parent: string;
  transformer: any;
  params: any;
  ref?: string;
}

function fakePluginBuilder(plugin: any, applied: Applied[], deleted: string[]): void {
  const builder = () => {
    const b: any = {
      to: (parent: string) => ({
        apply: (transformer: any, params: any, options?: { ref?: string }) => {
          applied.push({ parent, transformer, params, ref: options?.ref });
          return b;
        },
      }),
      delete: (ref: string) => {
        deleted.push(ref);
        return b;
      },
      commit: async () => undefined,
    };
    return b;
  };
  plugin.state.data.build = builder;
  const provider = (name: string) => ({
    name,
    defaultColorTheme: { name: 'element-symbol', props: {} },
    defaultSizeTheme: { name: 'physical', props: {} },
    getParams: () => ({}),
  });
  plugin.representation = {
    structure: {
      registry: {
        get: (name: string) => provider(name),
        default: { provider: provider('ball-and-stick') },
      },
      themes: {
        colorThemeRegistry: { get: (name: string) => ({ name, getParams: () => ({}) }) },
        sizeThemeRegistry: { get: (name: string) => ({ name, getParams: () => ({}) }) },
      },
    },
  };
}

function residueAtom(
  key: string,
  residueKey: string,
  x: number,
  y: number,
  z: number,
  patch: Partial<AtomRecord> = {},
): AtomRecord {
  return {
    key,
    chain: 'A',
    resi: '1',
    resn: 'GLY',
    name: 'CA',
    x,
    y,
    z,
    residueKey,
    isPolymer: true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: false,
    ...patch,
  } as unknown as AtomRecord;
}

function interactionsProjection(visible: boolean): ViewerProjection {
  return {
    objects: [],
    overlays: [
      {
        id: 'ov1',
        kind: 'interactions',
        visible,
        color: '#be185d',
        label: 'Interactions',
        segments: [
          {
            from: { objectId: 'obj', key: 'A:1:GLY:CA' },
            to: { objectId: 'obj', key: 'A:2:GLY:CA' },
            label: 'Hydrogen Bond',
            text: '2.90 Å',
            dashed: true,
          },
        ],
        markers: [],
        ligand: new Map([['obj', new Set(['B:1:MK1:C1'])]]),
        cutoff: 4,
        showLabels: true,
      },
    ],
    measurements: [],
  } as unknown as ViewerProjection;
}

describe('MolstarAdapter native interactions', () => {
  it('renders ligand contacts with Mol* own interactions representation and sticks', async () => {
    const { adapter, plugin, deleted } = makeAdapterFixture();
    const applied: Applied[] = [];
    fakePluginBuilder(plugin, applied, deleted);
    const structure: any = {
      currentPropertyData: {},
      customPropertyDescriptors: { reference: () => {}, add: () => {}, assets: () => {} },
    };
    addRecord(adapter, 'obj', [
      residueAtom('A:1:GLY:CA', 'A|1', 0, 0, 0),
      residueAtom('A:1:GLY:CB', 'A|1', 1, 0, 0),
      residueAtom('A:2:GLY:CA', 'A|2', 5, 0, 0),
      residueAtom('B:1:MK1:C1', 'B|1', 3, 3, 0, { resn: 'MK1', isPolymer: false, isOrganic: true }),
      residueAtom('B:1:MK1:O1', 'B|1', 3, 4, 0, { resn: 'MK1', isPolymer: false, isOrganic: true }),
    ], { structure });

    const bundles: string[][] = [];
    (adapter as any).bundleForStructure = (_structure: unknown, keys: ReadonlySet<string>) => {
      const list = [...keys].sort();
      bundles.push(list);
      return { elements: list.length > 0 ? [{ unit: {}, indices: {} }] : [] };
    };

    await (adapter as any).syncNativeInteractions(interactionsProjection(true));

    // One component under the structure cell, built from Mol*'s own transform.
    const comp = applied.find((a) => a.ref === 'ms/inter/ov1:obj/comp');
    expect(comp).toBeTruthy();
    expect(comp!.parent).toBe('ms/root/obj');
    expect(comp!.transformer).toBe(StateTransforms.Model.StructureComponent);
    expect(comp!.params.type.name).toBe('bundle');

    // Ligand and contacting residues are expanded to whole residues.
    expect(bundles).toHaveLength(1);
    expect(bundles[0]).toEqual([
      'A:1:GLY:CA',
      'A:1:GLY:CB',
      'A:2:GLY:CA',
      'B:1:MK1:C1',
      'B:1:MK1:O1',
    ]);

    // Sticks by default + Mol*'s native non-covalent interactions representation.
    const sticks = applied.find((a) => a.ref === 'ms/inter/ov1:obj/sticks');
    const nci = applied.find((a) => a.ref === 'ms/inter/ov1:obj/nci');
    expect(sticks!.parent).toBe('ms/inter/ov1:obj/comp');
    expect(sticks!.transformer).toBe(StateTransforms.Representation.StructureRepresentation3D);
    expect(sticks!.params.type.name).toBe('stick-junction');
    expect(sticks!.params.type.params.sizeFactor).toBe(0.2);
    expect(sticks!.params.type.params.visuals).toEqual([
      'intra-bond',
      'inter-bond',
      'stick-junction',
      'stick-ball',
    ]);
    expect(sticks!.params.type.params.visuals).not.toContain('element-sphere');
    expect(sticks!.params.type.params.multipleBonds).toBe('off');
    expect(sticks!.params.type.params.aromaticBonds).toBe(false);
    expect(sticks!.params.sizeTheme.name).toBe('physical');
    expect(nci!.parent).toBe('ms/inter/ov1:obj/comp');
    expect(nci!.transformer).toBe(StateTransforms.Representation.StructureRepresentation3D);
    expect(nci!.params.type.name).toBe('interactions');

    // The tool cutoff is published as the structure's InteractionsProvider props,
    // which the representation's ensureCustomProperties hook picks up.
    const props: any = InteractionsProvider.props(structure);
    expect(props.providers['cation-pi']).toMatchObject({ name: 'on', params: { distanceMax: 4 } });
    expect(props.providers['hydrogen-bonds']).toMatchObject({
      name: 'on',
      params: { distanceMax: 3.5 },
    });
    // Metal coordination stays capped at Mol*'s own 3.0 Å threshold rather than inflating to cutoff.
    expect(props.providers['metal-coordination']).toMatchObject({
      name: 'on',
      params: { distanceMax: 3 },
    });

    // An unchanged projection must not rebuild anything.
    await (adapter as any).syncNativeInteractions(interactionsProjection(true));
    expect(applied).toHaveLength(3);

    // Hiding the overlay removes the nodes children-first.
    await (adapter as any).syncNativeInteractions(interactionsProjection(false));
    expect(deleted).toEqual([
      'ms/inter/ov1:obj/nci',
      'ms/inter/ov1:obj/sticks',
      'ms/inter/ov1:obj/comp',
    ]);
  });

  it('keeps a valid MolstarAdapter class contract', () => {
    expect(new MolstarAdapter()).toBeInstanceOf(MolstarAdapter);
  });
});

// ---------------------------------------------------------------------------
// Measure picking defaults
// ---------------------------------------------------------------------------

function atomLine(
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
  x: number,
  y: number,
  z: number,
  elem: string,
): string {
  const line = Array.from({ length: 80 }, () => ' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, 'ATOM  ');
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(resi).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

const MEASURE_PDB = [
  'HEADER    NATIVE INTERACTIONS FIXTURE',
  atomLine(1, 'N', 'ALA', 'A', 1, 0.0, 1.0, 0.0, 'N'),
  atomLine(2, 'CA', 'ALA', 'A', 1, 0.0, 0.0, 0.0, 'C'),
  atomLine(3, 'CB', 'ALA', 'A', 1, 1.5, 0.0, 0.0, 'C'),
  atomLine(4, 'C', 'ALA', 'A', 1, 1.0, 0.0, 0.0, 'C'),
  'END',
].join('\n') + '\n';

function hitFor(objectId: string, key: string): ViewerAtomHit {
  return { objectId, key, cssX: 10, cssY: 20, atomX: 0, atomY: 0, depth: 0 };
}

function pointerInfo(patch: Partial<ViewerPointerInfo> = {}): ViewerPointerInfo {
  return {
    cssX: 50,
    cssY: 60,
    clientX: 150,
    clientY: 160,
    button: 0,
    shiftKey: false,
    ctrlKey: false,
    altKey: false,
    metaKey: false,
    ...patch,
  };
}

class FakeViewer {
  callbacks: ViewerCallbacks | null = null;
  findRequests: ViewerFindAtomRequest[] = [];
  xrayCalls: (Map<string, Set<string>> | null)[] = [];
  focused: { selection: Map<string, Set<string>>; options?: ViewerFocusOptions }[] = [];
  projected = new Map<string, { x: number; y: number }>();

  async mount(_container: HTMLElement, callbacks: ViewerCallbacks): Promise<void> {
    this.callbacks = callbacks;
  }
  async unmount(): Promise<void> {}
  isMounted(): boolean {
    return true;
  }
  async loadObject(objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    return {
      rawAtoms: parsePdbRawAtomsFallback(params.sourceText),
      bonds: [],
      title: params.name ?? objectId,
    };
  }
  async removeObject(): Promise<void> {}
  async clearObjects(): Promise<void> {}
  project(): void {}
  focusSelection(selection: Map<string, Set<string>>, options?: ViewerFocusOptions): void {
    this.focused.push({ selection, options });
  }
  resetCamera(): void {}
  setMousePreset(): void {}
  setPointerIntent(): void {}
  async capturePng(): Promise<void> {}
  setXRay(selection: Map<string, Set<string>> | null): void {
    this.xrayCalls.push(selection);
  }
  pickAtomAt(): ViewerAtomHit | undefined {
    return undefined;
  }
  findAtom(request: ViewerFindAtomRequest): ViewerFoundAtom | undefined {
    this.findRequests.push(request);
    return undefined;
  }
  projectAtom(objectId: string, key: string): { x: number; y: number } | undefined {
    return this.projected.get(`${objectId}|${key}`);
  }
  getCameraSnapshot(): unknown {
    return null;
  }
  setCameraSnapshot(): void {}
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function measureSession(): Promise<{ session: StudioSession; viewer: FakeViewer }> {
  const viewer = new FakeViewer();
  const session = new StudioSession({
    createViewer: async () => viewer as unknown as ViewerPort,
  });
  await session.mountViewer({} as HTMLElement);
  await session.openPdbText(MEASURE_PDB, 'measure');
  await settle();
  session.setActiveTool('measure');
  return { session, viewer };
}

describe('Measure picking defaults', () => {
  it('hovers the atom under the cursor without the CA magnet or X-ray peek', async () => {
    const { session, viewer } = await measureSession();
    viewer.callbacks!.onPointerMove(pointerInfo({ hit: hitFor('measure', 'A:1:ALA:CB') }));

    const view = session.getView();
    expect(viewer.findRequests).toHaveLength(0);
    expect(view.snap?.label).toBe('Snap → A:ALA1:CB');
    expect(view.xrayPeek).toBe(false);
    expect(viewer.xrayCalls.at(-1)).toBeNull();
  });

  it('measures the clicked atom, not the hovered one', async () => {
    const { session, viewer } = await measureSession();
    viewer.callbacks!.onPointerMove(pointerInfo({ hit: hitFor('measure', 'A:1:ALA:CB') }));
    viewer.callbacks!.onClick(pointerInfo({ hit: hitFor('measure', 'A:1:ALA:CA') }));

    expect(session.getView().measurePicks).toEqual(['A:ALA1:CA']);
  });

  it('centers a result row without shrinking the camera clip sphere', async () => {
    const { session, viewer } = await measureSession();
    viewer.callbacks!.onClick(pointerInfo({ hit: hitFor('measure', 'A:1:ALA:N') }));
    viewer.callbacks!.onClick(pointerInfo({ hit: hitFor('measure', 'A:1:ALA:CA') }));
    await settle();

    const result = session.getView().results.find((item) => item.tool === 'distance')!;
    expect(result).toBeTruthy();
    await session.focusResultRow(result.id, result.rows[0]!.id);

    expect(viewer.focused).toHaveLength(1);
    expect(viewer.focused[0]!.options).toEqual({ centerOnly: true });
  });
});
