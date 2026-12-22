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

/** The class the adapter adds on mount and removes at the very end of a teardown. */
const HOST_CLASS = 'molstudio-viewport-host';

/** A container that only tracks the host class the adapter toggles on it. */
function hostContainer() {
  const classes = new Set<string>();
  const container = {
    tagName: 'DIV',
    classList: {
      add: (name: string) => void classes.add(name),
      remove: (name: string) => void classes.delete(name),
      contains: (name: string) => classes.has(name),
    },
  } as unknown as HTMLElement;
  return { container, hasHostClass: () => classes.has(HOST_CLASS) };
}

/**
 * A viewer that tears down the way the adapter does: the host class of the
 * container goes last, after the awaits, so a teardown that lands after the
 * next mount strips the CSS of the viewport that is on display.
 */
class HostViewer extends FakeViewer {
  readonly events: string[];
  readonly label: string;
  /** Resolves once this viewer is on the container. */
  readonly whenMounted: Promise<void>;
  private announceMounted: () => void = () => {};

  constructor(events: string[], label: string) {
    super();
    this.events = events;
    this.label = label;
    this.whenMounted = new Promise<void>((resolve) => {
      this.announceMounted = resolve;
    });
  }

  async mount(container: HTMLElement, callbacks: ViewerCallbacks): Promise<void> {
    await super.mount(container, callbacks);
    container.classList.add(HOST_CLASS);
    this.events.push(`mount:${this.label}`);
    this.announceMounted();
  }

  async unmount(): Promise<void> {
    // The plugin, the React root and the DOM nodes go first; the container is
    // only touched once they are gone.
    await new Promise((resolve) => setTimeout(resolve, 0));
    this.mounted?.classList.remove(HOST_CLASS);
    this.events.push(`teardown:${this.label}`);
    await super.unmount();
  }
}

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

  it('keeps the second of two opens on one container after the first teardown lands', async () => {
    const host = hostContainer();
    const events: string[] = [];
    const first = new HostViewer(events, 'first');
    const second = new HostViewer(events, 'second');
    let created = 0;
    const controller = new CompareViewport(async () => (created++ === 0 ? first : second));

    await controller.open(host.container, request({ name: 'Repack v2' }));
    // The panel tears the viewport down without waiting for it and opens the
    // next revision on the same container straight away.
    const closing = controller.close();
    const opening = controller.open(host.container, request({ name: 'Minimize v3' }));
    await Promise.all([closing, opening]);

    // The teardown of the first viewport never lands after the second mount,
    // so the viewport on display keeps the host CSS the adapter gave it.
    expect(events).toEqual(['mount:first', 'teardown:first', 'mount:second']);
    expect(host.hasHostClass()).toBe(true);
    expect(second.mounted).toBe(host.container);
    expect(second.loads[0].params.name).toBe('Minimize v3');
    expect(first.unmounts).toBe(1);
    expect(second.unmounts).toBe(0);
    expect(controller.isOpen()).toBe(true);
  });

  it('tears a superseded open down exactly once', async () => {
    const host = hostContainer();
    const events: string[] = [];
    const first = new HostViewer(events, 'first');
    const second = new HostViewer(events, 'second');
    let created = 0;
    const controller = new CompareViewport(async () => (created++ === 0 ? first : second));

    // The first open is still loading when the second one supersedes it.
    let releaseLoad: () => void = () => {};
    const loading = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    const load = first.loadObject.bind(first);
    first.loadObject = async (objectId, params) => {
      await loading;
      return load(objectId, params);
    };

    const opening = controller.open(host.container, request({ name: 'Repack v2' }));
    await first.whenMounted;
    const superseded = controller.open(host.container, request({ name: 'Minimize v3' }));
    releaseLoad();
    await Promise.all([opening, superseded]);

    // A second teardown of the same viewer would land on the container the
    // second viewport is on.
    expect(first.unmounts).toBe(1);
    expect(events).toEqual(['mount:first', 'teardown:first', 'mount:second']);
    expect(host.hasHostClass()).toBe(true);
    expect(controller.isOpen()).toBe(true);
  });
});
