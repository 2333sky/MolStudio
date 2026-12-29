import { MolstarAdapter } from '@/engine/molstarAdapter';
import type { AtomRecord } from '@/domain/atoms';
import { StructureRepresentationRegistry } from 'molstar/lib/mol-repr/structure/registry.js';
import { ColorTheme } from 'molstar/lib/mol-theme/color.js';
import { SizeTheme } from 'molstar/lib/mol-theme/size.js';
import { registerElectrostaticsColorTheme } from '@/graphics/electrostatics/theme';
import { registerHydrophobicityColorThemes } from '@/graphics/surfaceProperties/hydrophobicity/colorThemes';

// ---------------------------------------------------------------------------
// Shared minimal fakes for the MolstarAdapter unit tests: enough camera,
// plugin, canvas, state-tree and container behaviour to exercise scheduling,
// focus delegation, surface coloring and clipping without WebGL or a DOM.
// ---------------------------------------------------------------------------

export interface FakeCameraState {
  position: [number, number, number];
  target: [number, number, number];
  radius: number;
  radiusMax: number;
  fov: number;
  mode: string;
  up: [number, number, number];
}

export class FakeCamera {
  state: FakeCameraState = {
    position: [0, 0, 10],
    target: [0, 0, 0],
    radius: 5,
    radiusMax: 10,
    fov: 0.7,
    mode: 'perspective',
    up: [0, 1, 0],
  };
  near = 1;
  far = 100;
  viewport = { x: 0, y: 0, width: 800, height: 600 };
  zoom = 10;
  setCalls: { snapshot: any; durationMs: number }[] = [];
  focusCalls: { target: number[]; radius: number }[] = [];
  private stateListeners = new Set<(state: FakeCameraState) => void>();
  stateChanged = {
    subscribe: (cb: (state: FakeCameraState) => void) => {
      this.stateListeners.add(cb);
      return { unsubscribe: () => this.stateListeners.delete(cb) };
    },
  };

  getSnapshot(): FakeCameraState {
    return {
      ...this.state,
      position: [...this.state.position] as any,
      target: [...this.state.target] as any,
      up: [...this.state.up] as any,
    };
  }

  setState(snapshot: any, durationMs = 0): void {
    this.setCalls.push({ snapshot, durationMs });
    if (typeof snapshot?.target !== 'undefined') this.state.target = [...snapshot.target] as any;
    if (typeof snapshot?.position !== 'undefined') this.state.position = [...snapshot.position] as any;
    if (typeof snapshot?.up !== 'undefined') this.state.up = [...snapshot.up] as any;
    if (typeof snapshot?.mode !== 'undefined') this.state.mode = snapshot.mode;
    if (typeof snapshot?.fov !== 'undefined') this.state.fov = snapshot.fov;
    if (typeof snapshot?.radius !== 'undefined') this.state.radius = snapshot.radius;
    if (typeof snapshot?.radiusMax !== 'undefined') this.state.radiusMax = snapshot.radiusMax;
    if (this.state.radius > this.state.radiusMax) this.state.radius = this.state.radiusMax;
    if (this.state.radius < 0.01) this.state.radius = 0.01;
    for (const cb of [...this.stateListeners]) cb(this.state);
  }

  getTargetDistance(radius: number): number {
    return radius * 2.5;
  }

  getFocus(target: number[], radius: number): any {
    this.focusCalls.push({ target: [...target], radius });
    return {
      target: [...target],
      position: [target[0], target[1], target[2] + radius * 2.5],
      radius,
    };
  }

  project(out: number[] | Float32Array, point: number[]): void {
    out[0] = point[0] * 0.1;
    out[1] = point[1] * 0.1;
    out[2] = 0;
    out[3] = 1;
  }
}

export class FakeCanvas {
  camera = new FakeCamera();
  reprCount = { value: 0 };
  props: any = { sceneRadiusFactor: 1 };
  renderObjects: any[] = [];
  setPropsCalls: any[] = [];
  clientWidth = 800;
  clientHeight = 600;
  identifyCalls: number[][] = [];
  identifyResult: any = undefined;
  lociCalls: any[] = [];
  lociResult: any = { loci: { kind: 'empty-loci' } };
  markCalls: { loci: any; action: any }[] = [];
  bounds = { left: 100, top: 50, right: 900, bottom: 650, width: 800, height: 600 };

  getRenderObjects(): any[] {
    return this.renderObjects;
  }

  setProps(props: any): void {
    this.setPropsCalls.push(props);
    if (props.camera?.manualReset !== undefined) this.props = { ...this.props, ...props };
  }

  getBoundingClientRect() {
    return this.bounds;
  }

  identify(target: number[]): any {
    this.identifyCalls.push([target[0], target[1]]);
    return this.identifyResult;
  }

  getLoci(id: any): any {
    this.lociCalls.push(id);
    return this.lociResult;
  }

  mark(loci: any, action: any): void {
    this.markCalls.push({ loci, action });
  }
}

export interface AdapterFixture {
  adapter: MolstarAdapter;
  plugin: any;
  canvas3d: FakeCanvas;
  canvas: FakeCanvas;
  container: any;
  camera: FakeCamera;
  deleted: string[];
  calls: {
    focusLoci: { loci: any; options: any }[];
    focusSphere: { sphere: any; options: any }[];
    setSnapshot: { snapshot: any; durationMs: number | undefined }[];
    reset: { snapshot: any; durationMs: number | undefined }[];
    highlightOnly: any[];
    clearHighlights: number;
    updateBehavior: { behavior: any; params: any }[];
    addedProviders: any[];
    removedProviders: any[];
    focusClears: number;
    deselectAll: number;
    selects: any[];
  };
}

export function makeAdapterFixture(): AdapterFixture {
  const canvas3d = new FakeCanvas();
  const canvas = canvas3d;
  const deleted: string[] = [];
  const calls: AdapterFixture['calls'] = {
    focusLoci: [],
    focusSphere: [],
    setSnapshot: [],
    reset: [],
    highlightOnly: [],
    clearHighlights: 0,
    updateBehavior: [],
    addedProviders: [],
    removedProviders: [],
    focusClears: 0,
    deselectAll: 0,
    selects: [],
  };
  const container = {
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ left: 80, top: 30, right: 980, bottom: 730, width: 900, height: 700 }),
    querySelector: (selector: string) => (selector === 'canvas' ? canvas : null),
  };
  const cells = new Map<string, any>();
  let autoRefSeq = 0;
  const makeBuilder = () => {
    let currentRef: string | undefined;
    const builder: any = {
      to(ref: string) {
        currentRef = ref;
        return builder;
      },
      apply(_tr: any, params: any, opts?: { ref?: string }) {
        const ref = opts?.ref ?? `ms/fake/auto-${++autoRefSeq}`;
        cells.set(ref, {
          transform: { ref, params, parent: currentRef },
          obj: { data: {} },
        });
        currentRef = ref;
        return builder;
      },
      update(paramsOrFn: any) {
        if (currentRef) {
          const cell = cells.get(currentRef) ?? {
            transform: { ref: currentRef, params: {} },
            obj: { data: {} },
          };
          const oldParams = cell.transform?.params ?? {};
          const result =
            typeof paramsOrFn === 'function' ? paramsOrFn(oldParams) : paramsOrFn;
          const nextParams = result === undefined ? oldParams : result;
          cells.set(currentRef, {
            ...cell,
            transform: { ...cell.transform, params: nextParams },
          });
        }
        return builder;
      },
      delete(ref: string) {
        deleted.push(ref);
        cells.delete(ref);
        return builder;
      },
      commit: async () => undefined,
    };
    return builder;
  };
  const plugin: any = {
    canvas3d,
    canvas3dContext: { canvas },
    representation: {
      structure: {
        registry: new StructureRepresentationRegistry(),
        themes: {
          colorThemeRegistry: ColorTheme.createRegistry(),
          sizeThemeRegistry: SizeTheme.createRegistry(),
        },
      },
    },
    managers: {
      camera: {
        focusLoci: (loci: any, options: any) => calls.focusLoci.push({ loci, options }),
        focusSphere: (sphere: any, options: any) => calls.focusSphere.push({ sphere, options }),
        setSnapshot: (snapshot: any, durationMs: number | undefined) =>
          calls.setSnapshot.push({ snapshot, durationMs }),
        reset: (snapshot: any, durationMs: number | undefined) => calls.reset.push({ snapshot, durationMs }),
      },
      interactivity: {
        lociHighlights: {
          highlightOnly: (current: any) => calls.highlightOnly.push(current),
          clearHighlights: () => {
            calls.clearHighlights += 1;
          },
          addProvider: (provider: any) => {
            calls.addedProviders.push(provider);
          },
          removeProvider: (provider: any) => {
            calls.removedProviders.push(provider);
          },
        },
        lociSelects: {
          deselectAll: () => {
            calls.deselectAll += 1;
          },
          select: (entry: any) => {
            calls.selects.push(entry);
          },
        },
      },
      structure: {
        focus: {
          clear: () => {
            calls.focusClears += 1;
          },
        },
      },
    },
    state: {
      updateBehavior: async (behavior: any, params: any) => {
        calls.updateBehavior.push({ behavior, params });
      },
      data: {
        cells,
        build: makeBuilder,
      },
    },
  };
  registerElectrostaticsColorTheme(plugin);
  registerHydrophobicityColorThemes(plugin);
  const adapter = new MolstarAdapter();
  (adapter as any).plugin = plugin;
  (adapter as any).container = container;
  return { adapter, plugin, canvas3d, canvas, container, camera: canvas3d.camera, deleted, calls };
}

export function setScene(canvas: FakeCanvas, objects: { center: number[]; radius: number }[]): void {
  canvas.renderObjects = objects.map((o) => ({
    state: { visible: true },
    values: {
      drawCount: { ref: { value: 1 } },
      boundingSphere: { ref: { value: { center: o.center, radius: o.radius } } },
    },
  }));
  canvas.reprCount.value = objects.length;
}

export function atom(key: string, resi: string, x: number, y: number, z: number): AtomRecord {
  return { key, chain: 'A', resi, resn: 'GLY', name: 'CA', x, y, z } as AtomRecord;
}

export function addRecord(
  adapter: MolstarAdapter,
  id: string,
  atoms: AtomRecord[],
  options: { rootRef?: string; atomsByUnit?: Map<any, string[]>; structure?: any } = {},
): void {
  const rootRef = options.rootRef ?? `ms/root/${id}`;
  (adapter as any).records.set(id, {
    objectId: id,
    name: id,
    format: 'pdb',
    rootRef,
    createdRefs: [`ms/data/${id}`, `ms/model/${id}`],
    structure: options.structure ?? {},
    atoms,
    rawAtoms: [],
    posByKey: new Map(atoms.map((a) => [a.key, { x: a.x, y: a.y, z: a.z }])),
    atomsByUnit: options.atomsByUnit ?? new Map(),
  });
  (adapter as any).objectVisible.set(id, true);
}
