import { describe, expect, it, vi } from 'vitest';
import type { RawAtom } from '@/domain/atoms';
import type {
  ViewerCallbacks,
  ViewerLoadedObject,
  ViewerLoadParams,
  ViewerProjection,
  ViewerPort,
} from '@/engine/types';
import { COMPARE_OBJECT_ID, CompareViewport } from '@/tmol/compareViewport';

/**
 * Second viewport contract: it owns its own viewer, shows one pinned revision
 * coloured on the fixed scale of the comparison, never touches the main scene,
 * and never leaves a viewer mounted for work that was superseded or failed.
 */

function rawAtom(overrides: Partial<RawAtom> = {}): RawAtom {
  return {
    id: 1,
    chain: 'A',
    resSeq: 1,
    insCode: '',
    resn: 'ALA',
    name: 'CA',
    altloc: '',
    elem: 'C',
    x: 0,
    y: 0,
    z: 0,
    isPolymer: true,
    isSolvent: false,
    ...overrides,
  };
}

const RAW: RawAtom[] = [
  rawAtom({ id: 1, name: 'N', elem: 'N', x: 0 }),
  rawAtom({ id: 2, name: 'CA', elem: 'C', x: 1.5 }),
  rawAtom({ id: 3, resSeq: 2, resn: 'ASP', name: 'N', elem: 'N', x: 3 }),
  rawAtom({ id: 4, resSeq: 2, resn: 'ASP', name: 'CA', elem: 'C', x: 4.5 }),
];

class FakeViewer implements ViewerPort {
  mounted: HTMLElement | null = null;
  unmounts = 0;
  loads: { objectId: string; params: ViewerLoadParams }[] = [];
  projections: ViewerProjection[] = [];
  cameras: unknown[] = [];
  resets = 0;

  constructor(private readonly failOnLoad = false) {}

  async mount(container: HTMLElement, _callbacks: ViewerCallbacks): Promise<void> {
    this.mounted = container;
  }

  async unmount(): Promise<void> {
    this.unmounts += 1;
    this.mounted = null;
  }

  isMounted(): boolean {
    return this.mounted !== null;
  }

  async loadObject(objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    if (this.failOnLoad) throw new Error('load failed');
    this.loads.push({ objectId, params });
    return { rawAtoms: RAW, bonds: [] };
  }

  async removeObject(): Promise<void> {}

  async clearObjects(): Promise<void> {}

  project(projection: ViewerProjection): void {
    this.projections.push(projection);
  }

  focusSelection(): void {}

  resetCamera(): void {
    this.resets += 1;
  }

  setMousePreset(): void {}

  setPointerIntent(): void {}

  async capturePng(): Promise<void> {}

  setXRay(): void {}

  pickAtomAt(): undefined {
    return undefined;
  }

  findAtom(): undefined {
    return undefined;
  }

  projectAtom(): undefined {
    return undefined;
  }

  getCameraSnapshot(): null {
    return null;
  }

  setCameraSnapshot(snapshot: unknown): void {
    this.cameras.push(snapshot);
  }
}

const CONTAINER = { tagName: 'DIV' } as unknown as HTMLElement;

function request(overrides: Partial<Parameters<CompareViewport['open']>[1]> = {}) {
  return {
    name: 'Repack v2',
    format: 'pdb' as const,
    sourceText: 'ATOM',
    colors: new Map<string, string>([['A|1', '#dc2626']]),
    background: '#101014',
    ...overrides,
  };
}

describe('comparison viewport', () => {
  it('loads the pinned revision under its own id and colours it on the fixed scale', async () => {
    const viewer = new FakeViewer();
    const controller = new CompareViewport(async () => viewer);

    await controller.open(CONTAINER, request());

    expect(controller.isOpen()).toBe(true);
    expect(viewer.loads).toEqual([
      { objectId: COMPARE_OBJECT_ID, params: { name: 'Repack v2', format: 'pdb', sourceText: 'ATOM' } },
    ]);
    const projection = viewer.projections.at(-1);
    const object = projection?.objects[0];
    expect(object?.objectId).toBe(COMPARE_OBJECT_ID);
    expect(object?.masks.cartoon.size).toBe(RAW.length);
    // Only the residues the comparison coloured are painted; the rest inherit.
    expect([...(object?.colors.entries() ?? [])]).toEqual([
      ['A:1:ALA:N', '#dc2626'],
      ['A:1:ALA:CA', '#dc2626'],
    ]);
    expect(projection?.background).toBe('#101014');
    expect(projection?.cameraMode).toBe('perspective');
    expect(viewer.resets).toBe(1);
  });

  it('copies a camera snapshot taken from the main viewport', async () => {
    const viewer = new FakeViewer();
    const controller = new CompareViewport(async () => viewer);
    await controller.open(CONTAINER, request());

    controller.matchCamera({ position: [1, 2, 3] });
    controller.matchCamera(null);
    controller.resetCamera();

    expect(viewer.cameras).toEqual([{ position: [1, 2, 3] }]);
    expect(viewer.resets).toBe(2);
  });

  it('replaces the viewer it opened before, and unmounts on close', async () => {
    const first = new FakeViewer();
    const second = new FakeViewer();
    let created = 0;
    const controller = new CompareViewport(async () => (created++ === 0 ? first : second));

    await controller.open(CONTAINER, request({ name: 'Repack v2' }));
    await controller.open(CONTAINER, request({ name: 'Minimize v3' }));
    await controller.close();

    expect(first.unmounts).toBe(1);
    expect(second.unmounts).toBe(1);
    expect(controller.isOpen()).toBe(false);
    expect(second.loads[0].params.name).toBe('Minimize v3');
  });

  it('creates nothing for an open that a close already superseded', async () => {
    const viewer = new FakeViewer();
    const factory = vi.fn(async () => viewer);
    const controller = new CompareViewport(factory);

    const pending = controller.open(CONTAINER, request());
    await controller.close();
    await pending;

    expect(factory).not.toHaveBeenCalled();
    expect(viewer.unmounts).toBe(0);
    expect(controller.isOpen()).toBe(false);
  });

  it('leaves nothing mounted when loading the revision fails', async () => {
    const viewer = new FakeViewer(true);
    const controller = new CompareViewport(async () => viewer);

    await expect(controller.open(CONTAINER, request())).rejects.toThrow('load failed');

    expect(viewer.unmounts).toBe(1);
    expect(controller.isOpen()).toBe(false);
  });
});
