import { describe, expect, it, vi } from 'vitest';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { StudioSession } from '@/stores/session';
import { parsePdbRawAtomsFallback } from '@/domain/pdb';
import { applyTransformToAtoms } from '@/domain/rigid';
import type { AtomRecord } from '@/domain/atoms';
import type { ViewerAtomHit, ViewerFindAtomRequest, ViewerFoundAtom, ViewerPointerInfo, ViewerProjection, ViewerPort } from '@/engine/types';

const BEHIND_Z = -999;
const THROW_Z = -888;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeAtom(objectId: string, key: string, x: number, y: number, z = 1, extra: Partial<AtomRecord> = {}): AtomRecord {
  return {
    key,
    objectId,
    chain: 'A',
    resi: '1',
    resSeq: 1,
    insCode: '',
    resn: 'ALA',
    name: 'CA',
    altloc: '',
    elem: 'C',
    x,
    y,
    z,
    isPolymer: true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: false,
    residueKey: `${objectId}|A|1`,
    bfactor: 10,
    id: 1,
    occupancy: 1,
    segi: '',
    ss: '',
    ...extra,
  };
}

function projectionFor(ids: string[], masksById: Record<string, Partial<Record<string, string[]>>> | null): ViewerProjection | null {
  if (!masksById) return null;
  const repKinds = ['cartoon', 'sticks', 'spheres', 'surface', 'lines', 'ribbon', 'dots', 'mesh'] as const;
  return {
    objects: ids.map((id) => {
      const m = masksById[id];
      const masks: Record<string, Set<string>> = {};
      for (const kind of repKinds) masks[kind] = new Set(m?.[kind] ?? []);
      return { objectId: id, visible: true, masks: masks as any, colors: new Map(), labels: new Map() };
    }),
    overlays: [],
    measurements: [],
    background: '#ffffff',
    lighting: 'classic',
    clipping: { enabled: false, mode: 'slab', near: 5, far: 15 },
    cameraMode: 'perspective',
    stickRadius: 0.2,
  } as unknown as ViewerProjection;
}

/** Uncached line-for-line reference of the original pickInternal. */
function referencePick(
  adapter: MolstarAdapter,
  cssX: number,
  cssY: number,
  maxDistance: number,
  predicate?: (atom: AtomRecord) => boolean,
): ViewerFoundAtom | undefined {
  const a = adapter as any;
  const frame = a.getProjectionFrame();
  let best: { hit: ViewerAtomHit; atom: AtomRecord; distance: number; depth: number } | undefined;
  for (const record of a.records.values()) {
    if (a.objectVisible.get(record.objectId) === false) continue;
    const visible = a.visibleKeySet(record.objectId);
    if (visible && visible.size === 0) continue;
    for (const atom of record.atoms) {
      if (predicate && !predicate(atom)) continue;
      if (visible && !visible.has(atom.key.replace(/#\d+$/, ''))) continue;
      const proj = frame
        ? a.projectPointWithFrame(frame, atom.x, atom.y, atom.z)
        : a.projectPoint(atom.x, atom.y, atom.z);
      if (!proj) continue;
      const dist = Math.hypot(proj.x - cssX, proj.y - cssY);
      if (dist > maxDistance) continue;
      if (!best || dist < best.distance - 0.01 || (Math.abs(dist - best.distance) <= 0.01 && proj.depth < best.depth)) {
        best = {
          distance: dist,
          depth: proj.depth,
          atom,
          hit: {
            objectId: record.objectId,
            key: atom.key,
            cssX,
            cssY,
            atomX: proj.x,
            atomY: proj.y,
            depth: proj.depth,
          },
        };
      }
    }
  }
  if (!best) return undefined;
  return { hit: best.hit, atom: best.atom, distance: best.distance };
}

function referencePickAtomAt(adapter: MolstarAdapter, cssX: number, cssY: number): ViewerAtomHit | undefined {
  return referencePick(adapter, cssX, cssY, 14)?.hit;
}

function captureCalls<T>(rig: FakeRig, fn: () => T): { result: T; calls: number } {
  const before = rig.projectSpy.mock.calls.length;
  const result = fn();
  return { result, calls: rig.projectSpy.mock.calls.length - before };
}

interface FakeRig {
  adapter: any;
  cam: any;
  projectSpy: ReturnType<typeof vi.fn>;
  projectionView: number[];
  canvasRect: { left: number; top: number; width: number; height: number; right: number; bottom: number };
  containerRect: { left: number; top: number; width: number; height: number; right: number; bottom: number };
  worldForCss: (cssX: number, cssY: number, depth?: number) => { x: number; y: number; z: number };
  addRecord: (id: string, atoms: AtomRecord[]) => any;
}

function makeRig(opts: { withGpu?: boolean } = {}): FakeRig {
  const adapter = new MolstarAdapter() as any;
  const projectionView = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const cam: any = {
    viewport: { x: 0, y: 0, width: 800, height: 600 },
    projectionView,
  };
  const projectSpy = vi.fn((out: number[], pt: number[]) => {
    if (pt[2] === THROW_Z) throw new Error('mock project failure');
    const m = cam.projectionView;
    out[0] = m[0]! * pt[0]! + m[4]! * pt[1]! + m[8]! * pt[2]! + m[12]!;
    out[1] = m[1]! * pt[0]! + m[5]! * pt[1]! + m[9]! * pt[2]! + m[13]!;
    out[2] = m[2]! * pt[0]! + m[6]! * pt[1]! + m[10]! * pt[2]! + m[14]!;
    out[3] = pt[2] === BEHIND_Z ? -1 : m[15]!;
    return out;
  });
  cam.project = projectSpy;
  const canvasRect = { left: 10, top: 15, width: 800, height: 600, right: 810, bottom: 615 };
  const containerRect = { left: 0, top: 0, width: 820, height: 620, right: 820, bottom: 620 };
  const canvasStub = { getBoundingClientRect: () => ({ ...canvasRect }) };
  const container = {
    getBoundingClientRect: () => ({ ...containerRect }),
    querySelector: (sel: string) => (sel === 'canvas' ? canvasStub : null),
  };
  adapter.container = container;
  adapter.plugin = {
    canvas3d: {
      camera: cam,
      ...(opts.withGpu
        ? { identify: vi.fn(() => undefined), getLoci: vi.fn(() => undefined) }
        : {}),
    },
    canvas3dContext: { canvas: canvasStub },
  };
  adapter.latestProjection = null;

  const rig: FakeRig = {
    adapter,
    cam,
    projectSpy,
    projectionView,
    canvasRect,
    containerRect,
    worldForCss(cssX, cssY, depth = 1) {
      const f = adapter.getProjectionFrame();
      return {
        x: cssX - f.offsetX,
        y: f.canvasHeight + f.offsetY - cssY,
        z: depth,
      };
    },
    addRecord(id, atoms) {
      const record = {
        objectId: id,
        name: id,
        format: 'pdb',
        rootRef: `ms/root/${id}`,
        createdRefs: [],
        structure: {} as any,
        atoms,
        rawAtoms: [],
        posByKey: new Map(atoms.map((a) => [a.key, { x: a.x, y: a.y, z: a.z }])),
        atomsByUnit: new Map(),
      };
      adapter.records.set(id, record);
      adapter.objectVisible.set(id, true);
      return record;
    },
  };
  return rig;
}

describe('AC2: CPU full-scan path attribution', () => {
  it('uses GPU identify on pointerInfo when available and CPU fallback only without GPU identify', () => {
    const rig = makeRig({ withGpu: true });
    const atom = makeAtom('obj', 'A:1:ALA:CA', 20, 580, 1); // css ~(30,35)
    rig.addRecord('obj', [atom]);
    const pickAtomAtSpy = vi.spyOn(rig.adapter, 'pickAtomAt');
    const ev = { clientX: 30, clientY: 35, button: 0, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false } as unknown as MouseEvent;

    rig.projectSpy.mockClear();
    (rig.adapter as any).pointerInfo(ev);
    expect(rig.cam ? (rig.adapter as any).plugin.canvas3d.identify : null).toHaveBeenCalledTimes(1);
    expect(pickAtomAtSpy).toHaveBeenCalledTimes(0);
    expect(rig.projectSpy).toHaveBeenCalledTimes(0);

    // Removing GPU identify switches to pickAtomAt -> CPU projection.
    (rig.adapter as any).plugin.canvas3d.identify = undefined;
    rig.projectSpy.mockClear();
    (rig.adapter as any).pointerInfo(ev);
    expect(pickAtomAtSpy).toHaveBeenCalledTimes(1);
    expect(rig.projectSpy).toHaveBeenCalledTimes(1); // 1 atom record projected
  });

  it('runs findAtom 0, 1, or 2 times from session.handlePointerMove per tool and magnet state', async () => {
    const atomLine = (serial: number, name: string, x: number, y: number): string => {
      const line = Array.from({ length: 80 }, () => ' ');
      const put = (start: number, value: string) => {
        for (let i = 0; i < value.length; i++) line[start + i] = value[i]!;
      };
      put(0, 'ATOM  ');
      put(6, String(serial).padStart(5));
      put(12, name.padEnd(4));
      put(17, 'ALA');
      put(21, 'A');
      put(22, '1');
      put(30, x.toFixed(3).padStart(8));
      put(38, y.toFixed(3).padStart(8));
      put(46, (0).toFixed(3).padStart(8));
      put(54, '  1.00');
      put(60, ' 20.00');
      put(76, ' C');
      return line.join('');
    };
    const pdb = [
      atomLine(1, 'N', 0, 0),
      atomLine(2, 'CA', 1.5, 0),
      atomLine(3, 'C', 2.5, 0),
      atomLine(4, 'CB', 2, 1),
      'END',
    ].join('\n') + '\n';

    class MinimalViewer {
      mounted = false;
      callbacks: any = null;
      findAtom = vi.fn<(req: ViewerFindAtomRequest) => ViewerFoundAtom | undefined>(() => undefined);
      async mount(_c: HTMLElement, cb: any) { this.mounted = true; this.callbacks = cb; }
      async unmount() { this.mounted = false; }
      isMounted() { return this.mounted; }
      async loadObject(_id: string, params: any) { return { rawAtoms: parsePdbRawAtomsFallback(params.sourceText), bonds: [] }; }
      async removeObject() {}
      async clearObjects() {}
      project() {}
      focusSelection() {}
      resetCamera() {}
      setMousePreset() {}
      setPointerIntent() {}
      async capturePng() {}
      setXRay() {}
      pickAtomAt() { return undefined; }
      projectAtom() { return undefined; }
      getCameraSnapshot() { return {}; }
      setCameraSnapshot() {}
    }

    const viewer = new MinimalViewer();
    const session = new StudioSession({ createViewer: async () => viewer as unknown as ViewerPort });
    await session.mountViewer({} as HTMLElement);
    await session.openPdbText(pdb, 'magnet');
    await new Promise((r) => setTimeout(r, 0));

    const objId = session.getView().objects[0]!.id;
    const domainObj = (session as any).domain.objects.find((o: any) => o.id === objId);
    const caKey = (domainObj.atoms as AtomRecord[]).find((a) => a.name === 'CA')!.key;
    const cKey = (domainObj.atoms as AtomRecord[]).find((a) => a.name === 'C')!.key;
    const caRecord = (domainObj.atoms as AtomRecord[]).find((a) => a.name === 'CA')!;

    const makeInfo = (hit?: ViewerAtomHit): ViewerPointerInfo => ({
      cssX: 10,
      cssY: 20,
      clientX: 10,
      clientY: 20,
      button: 0,
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      hit,
    });
    const hitFor = (key: string): ViewerAtomHit => ({ objectId: objId, key, cssX: 10, cssY: 20, atomX: 10, atomY: 20, depth: 1 });

    // 1. Non-measure tool: never calls findAtom even when magnet profile is true.
    session.setProfile({ enableXRayMeasurePeek: true });
    session.setActiveTool('pick');
    viewer.callbacks.onPointerMove(makeInfo(hitFor(cKey)));
    expect(viewer.findAtom).toHaveBeenCalledTimes(0);

    // 2. Measure tool with magnet disabled: still 0 findAtom calls.
    session.setProfile({ enableXRayMeasurePeek: false });
    session.setActiveTool('measure');
    viewer.callbacks.onPointerMove(makeInfo(hitFor(cKey)));
    expect(viewer.findAtom).toHaveBeenCalledTimes(0);

    // 3a. Measure + magnet on, CA found within 24px: 1 call (maxDistance 24).
    session.setProfile({ enableXRayMeasurePeek: true });
    viewer.findAtom.mockClear();
    viewer.findAtom.mockImplementationOnce(() => ({ atom: caRecord, distance: 2, hit: hitFor(caKey) }));
    viewer.callbacks.onPointerMove(makeInfo(hitFor(cKey)));
    expect(viewer.findAtom).toHaveBeenCalledTimes(1);
    expect(viewer.findAtom.mock.calls[0]![0].maxDistance).toBe(24);

    // 3b. Measure + magnet on, 24px miss, backbone C hit, 48px CA found: 2 calls (24 then 48).
    viewer.findAtom.mockReset();
    viewer.findAtom
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => ({ atom: caRecord, distance: 30, hit: hitFor(caKey) }));
    viewer.callbacks.onPointerMove(makeInfo(hitFor(cKey)));
    expect(viewer.findAtom.mock.calls.map((c) => (c[0] as ViewerFindAtomRequest).maxDistance)).toEqual([24, 48]);

    // 3c. Measure + magnet on, pointer over empty space (no hit): 1 call (24px only).
    viewer.findAtom.mockClear();
    viewer.findAtom.mockReturnValue(undefined);
    viewer.callbacks.onPointerMove(makeInfo(undefined));
    expect(viewer.findAtom).toHaveBeenCalledTimes(1);
    expect(viewer.findAtom.mock.calls[0]![0].maxDistance).toBe(24);
  });
});

describe('AC3: projection cache and screen grid', () => {
  it('projects N atoms once on cold cache and zero times for 50 stationary queries', () => {
    const rig = makeRig();
    const rand = mulberry32(7);
    const atoms: AtomRecord[] = [];
    for (let i = 0; i < 5000; i++) {
      const cssX = 50 + rand() * 700;
      const cssY = 50 + rand() * 500;
      const w = rig.worldForCss(cssX, cssY, 1 + (i % 50));
      atoms.push(makeAtom('obj', `k${i}`, w.x, w.y, w.z, { name: i % 5 === 0 ? 'CA' : 'C' }));
    }
    rig.addRecord('obj', atoms);

    rig.projectSpy.mockClear();
    const first = rig.adapter.findAtom({ cssX: 400, cssY: 300, maxDistance: 24 });
    const c1 = rig.projectSpy.mock.calls.length;
    expect(c1).toBe(5000);
    expect(first).toEqual(referencePick(rig.adapter, 400, 300, 24));

    const pred = (a: AtomRecord) => a.isPolymer && a.name === 'CA';
    for (let i = 0; i < 50; i++) {
      const cssX = 60 + ((i * 137) % 680);
      const cssY = 60 + ((i * 83) % 480);
      const measured = captureCalls(rig, () => rig.adapter.findAtom({ cssX, cssY, maxDistance: 24, predicate: pred }));
      expect(measured.calls).toBe(0);
      expect(measured.result).toEqual(referencePick(rig.adapter, cssX, cssY, 24, pred));
    }
  });

  it('spatial grid prunes candidates to far fewer than N and matches full scan', () => {
    const rig = makeRig();
    const N = 20_000;
    const rand = mulberry32(99);
    const atoms: AtomRecord[] = [];
    for (let i = 0; i < N; i++) {
      // Spread over a 6000x6000 CSS-px plane so a 24px radius covers few cells.
      const cssX = -2000 + rand() * 6000;
      const cssY = -2000 + rand() * 6000;
      const w = rig.worldForCss(cssX, cssY, 1);
      atoms.push(makeAtom('obj', `k${i}`, w.x, w.y, w.z));
    }
    rig.addRecord('obj', atoms);
    rig.adapter.findAtom({ cssX: 100, cssY: 100 }); // warm cache

    for (let q = 0; q < 20; q++) {
      const cssX = -1000 + q * 97;
      const cssY = 800 - q * 61;
      const pred = vi.fn(() => true);
      const measured = captureCalls(rig, () => rig.adapter.findAtom({ cssX, cssY, maxDistance: 24, predicate: pred }));
      expect(measured.calls).toBe(0); // cache never rebuilt during stationary queries
      expect(pred.mock.calls.length).toBeLessThan(N / 10);
      expect(measured.result).toEqual(referencePick(rig.adapter, cssX, cssY, 24, () => true));
    }
  });

  it('keeps cache disabled when frame is undefined and preserves projectPoint mock path', () => {
    const adapter = new MolstarAdapter() as any;
    adapter.plugin = {};
    const pSpy = vi.fn(() => ({ x: 10, y: 10, depth: 0 }));
    adapter.projectPoint = pSpy;
    riglessAdd(adapter, 'obj', [makeAtom('obj', 'a', 0, 0), makeAtom('obj', 'b', 1, 0)]);
    expect(adapter.pickAtomAt(10, 10)?.key).toBe('a');
    pSpy.mockClear();
    adapter.pickAtomAt(10, 10);
    expect(pSpy).toHaveBeenCalledTimes(2); // uncached per-atom projectPoint calls
  });

  it('does not cache when camera matrices are unavailable, uses fallback projection/view key when projectionView missing', () => {
    const rig = makeRig();
    rig.addRecord('obj', [makeAtom('obj', 'a', 10, 10), makeAtom('obj', 'b', 20, 10)]);
    delete rig.cam.projectionView;
    // No projectionView and no projection/view matrices -> uncached original path.
    rig.projectSpy.mockClear();
    rig.adapter.pickAtomAt(20, 100);
    const firstCalls = rig.projectSpy.mock.calls.length;
    rig.adapter.pickAtomAt(20, 100);
    expect(rig.projectSpy.mock.calls.length).toBe(firstCalls * 2);

    // Provide projection + view 16-element matrices as fallback key source.
    const pv = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    rig.cam.projection = [...pv];
    rig.cam.view = [...pv];
    rig.projectSpy.mockClear();
    rig.adapter.pickAtomAt(20, 100);
    expect(rig.projectSpy).toHaveBeenCalledTimes(2);
    rig.projectSpy.mockClear();
    rig.adapter.pickAtomAt(20, 100);
    expect(rig.projectSpy).toHaveBeenCalledTimes(0); // cached with fallback key
    // Mutate fallback view matrix value -> invalidates.
    rig.cam.view[12] = 5;
    rig.adapter.pickAtomAt(20, 100);
    expect(rig.projectSpy).toHaveBeenCalledTimes(2);
  });
});

function riglessAdd(adapter: any, id: string, atoms: AtomRecord[]): void {
  adapter.records.set(id, {
    objectId: id,
    name: id,
    format: 'pdb',
    rootRef: `ms/root/${id}`,
    createdRefs: [],
    structure: {} as any,
    atoms,
    rawAtoms: [],
    posByKey: new Map(),
    atomsByUnit: new Map(),
  });
  adapter.objectVisible.set(id, true);
}

describe('AC5: exact equivalence, tie-breaks, boundaries and invalidation', () => {
  it('matches reference across >=200 randomized multi-object visibility/mask/camera scenarios', () => {
    const rand = mulberry32(0x34ac5eed);
    const adapterIds = ['obj0', 'obj1', 'obj2', 'obj3'];
    const predicates: Array<((a: AtomRecord) => boolean) | undefined> = [
      undefined,
      (a) => a.isPolymer && a.name === 'CA',
      (a) => a.chain === 'B',
      (a) => a.name === 'CB',
    ];

    for (let trial = 0; trial < 220; trial++) {
      const rig = makeRig();
      const allKeys: Record<string, string[]> = {};
      const screenAtoms: Array<{ cssX: number; cssY: number; id: string }> = [];
      for (const id of adapterIds) {
        const count = 30 + Math.floor(rand() * 80);
        const atoms: AtomRecord[] = [];
        allKeys[id] = [];
        for (let i = 0; i < count; i++) {
          // Include negative and off-viewport coordinates plus occasional invalid projections.
          const cssX = -180 + rand() * 1100;
          const cssY = -160 + rand() * 920;
          const special = rand();
          const depth = special < 0.03 ? BEHIND_Z : special < 0.05 ? THROW_Z : Math.floor(rand() * 20) * 0.5;
          const w = rig.worldForCss(cssX, cssY, depth);
          const suffix = rand() < 0.15 ? '#2' : '';
          const key = `${id}:A:${1 + (i % 10)}:ALA:${['CA', 'C', 'N', 'CB'][i % 4]}${suffix}`;
          allKeys[id]!.push(key);
          atoms.push(
            makeAtom(id, key, w.x, w.y, w.z, {
              chain: i % 3 === 0 ? 'B' : 'A',
              name: ['CA', 'C', 'N', 'CB'][i % 4]!,
              isPolymer: rand() > 0.2,
            }),
          );
          if (screenAtoms.length < 500) screenAtoms.push({ cssX, cssY, id });
        }
        rig.addRecord(id, atoms);
        rig.adapter.objectVisible.set(id, rand() > 0.18);
      }

      // Random latestProjection masks: null, empty masks for some objects, partial masks with #2 suffixes.
      const maskMode = trial % 4;
      if (maskMode === 1) {
        const masksById: Record<string, Record<string, string[]>> = {};
        for (const id of adapterIds) {
          masksById[id] = trial % 8 === 1 && id === 'obj1'
            ? {} // every rep mask empty -> hidden even if objectVisible true
            : { sticks: (allKeys[id] ?? []).filter(() => rand() > 0.5).map((k) => (rand() < 0.3 ? `${k}#2` : k.replace(/#\d+$/, ''))) };
        }
        rig.adapter.latestProjection = projectionFor(adapterIds, masksById);
      } else if (maskMode === 2) {
        // Only obj0 listed in projection objects; missing objects get visible=undefined.
        rig.adapter.latestProjection = projectionFor(['obj0'], { obj0: { cartoon: (allKeys.obj0 ?? []).slice(0, 15) } });
      } else {
        rig.adapter.latestProjection = null;
      }

      // Perturb camera viewport slightly on some trials.
      if (trial % 3 === 0) {
        rig.cam.viewport.x = -7;
        rig.canvasRect.width = 850;
        rig.canvasRect.right = rig.canvasRect.left + 850;
      }

      // Pre-warm cache entries for all records while visible so subsequent
      // visibility/mask-only changes never trigger projection rebuilds.
      const savedVis = adapterIds.map((id) => rig.adapter.objectVisible.get(id) as boolean);
      const savedProj = rig.adapter.latestProjection;
      for (const id of adapterIds) rig.adapter.objectVisible.set(id, true);
      rig.adapter.latestProjection = null;
      rig.adapter.findAtom({ cssX: 0, cssY: 0, maxDistance: 1 });
      adapterIds.forEach((id, idx) => rig.adapter.objectVisible.set(id, savedVis[idx]!));
      rig.adapter.latestProjection = savedProj;

      for (let q = 0; q < 6; q++) {
        const anchor = screenAtoms[Math.floor(rand() * screenAtoms.length)]!;
        const cssX = rand() < 0.7 ? anchor.cssX + (rand() - 0.5) * 30 : rand() * 800 - 50;
        const cssY = rand() < 0.7 ? anchor.cssY + (rand() - 0.5) * 30 : rand() * 600;
        const radius = [14, 24, 48, 0, 7.5][q % 5]!;
        const pred = predicates[(trial + q) % predicates.length];

        if (q % 2 === 0) {
          expect(rig.adapter.findAtom({ cssX, cssY, maxDistance: radius, predicate: pred })).toEqual(
            referencePick(rig.adapter, cssX, cssY, radius, pred),
          );
        } else {
          expect(rig.adapter.pickAtomAt(cssX, cssY)).toEqual(referencePickAtomAt(rig.adapter, cssX, cssY));
        }

        // Mutate visibility/masks mid-warmth without touching camera: cache must
        // stay valid for projection yet apply filters live.
        if (q === 2) {
          rig.adapter.objectVisible.set('obj0', rig.adapter.objectVisible.get('obj0') === false);
          const measured = captureCalls(rig, () => rig.adapter.pickAtomAt(cssX, cssY));
          expect(measured.calls).toBe(0);
          expect(measured.result).toEqual(referencePickAtomAt(rig.adapter, cssX, cssY));
        }
      }
    }
  });

  it('honours exact boundary distances maxDistance, +/-1e-9 across 14/24/48px radii and cell edges', () => {
    for (const radius of [14, 24, 48]) {
      const rig = makeRig();
      const cssX = 128; // exact cell boundary multiple of 64
      const cssY = 64;
      const at = (dx: number, dy: number, key: string, depth = 5) => {
        const w = rig.worldForCss(cssX + dx, cssY + dy, depth);
        return makeAtom('obj', key, w.x, w.y, w.z);
      };
      // Only atom at radius - 1e-9 is pickable when far ones are outside radius.
      rig.addRecord('near', [at(radius - 1e-9, 0, 'near-minus')]);
      rig.addRecord('on', [at(-radius, 0, 'on-boundary')]);
      rig.addRecord('far', [at(radius + 1e-9, 0, 'far-plus'), at(0, radius + 1e-9, 'far-y-plus')]);
      expect(rig.adapter.findAtom({ cssX, cssY, maxDistance: radius })).toEqual(referencePick(rig.adapter, cssX, cssY, radius));
      expect(rig.adapter.findAtom({ cssX, cssY, maxDistance: radius })?.atom.key).toBe('near-minus');

      // Alone at radius + 1e-9 -> miss; at exact radius -> hit.
      const rig2 = makeRig();
      const wFar = rig2.worldForCss(cssX, cssY + radius + 1e-9, 3);
      rig2.addRecord('farOnly', [makeAtom('farOnly', 'far', wFar.x, wFar.y, wFar.z)]);
      expect(rig2.adapter.findAtom({ cssX, cssY, maxDistance: radius })).toBeUndefined();
      expect(rig2.adapter.pickAtomAt(cssX, cssY)).toBeUndefined();

      const rig3 = makeRig();
      const wOn = rig3.worldForCss(cssX - radius, cssY, 3); // x = cssX - radius, cssY same -> cell boundary
      rig3.addRecord('onOnly', [makeAtom('onOnly', 'on', wOn.x, wOn.y, wOn.z)]);
      expect(rig3.adapter.findAtom({ cssX, cssY, maxDistance: radius })?.atom.key).toBe('on');
    }
  });

  it('breaks ties by 0.01px epsilon rule then depth then original atom order across cells and records', () => {
    const rig = makeRig();
    // Query x = 64 (cell boundary 0 | 1), y = 100.
    const qx = 64;
    const qy = 100;
    // Atom B (index 0, cell 1 at x=64.005, dist~0.005, depth 10) vs Atom A (index 1, cell 0 at x=63.995, dist~0.005, depth 2).
    // Distance diff <= 0.01 -> shallower depth (A, depth 2) must win despite higher atom index and cell 0 visited last.
    const wB = rig.worldForCss(qx + 0.005, qy, 10);
    const wA = rig.worldForCss(qx - 0.005, qy, 2);
    rig.addRecord('obj', [
      makeAtom('obj', 'first-B-cell1', wB.x, wB.y, wB.z),
      makeAtom('obj', 'second-A-cell0', wA.x, wA.y, wA.z),
    ]);
    expect(rig.adapter.findAtom({ cssX: qx, cssY: qy, maxDistance: 24 })?.atom.key).toBe('second-A-cell0');
    expect(rig.adapter.findAtom({ cssX: qx, cssY: qy, maxDistance: 24 })).toEqual(referencePick(rig.adapter, qx, qy, 24));

    // Distance diff 0.02 (> 0.01) -> closer wins even if deeper.
    const wFarther = rig.worldForCss(qx - 0.02, qy, 1); // dist 0.02
    const wCloser = rig.worldForCss(qx + 0.0, qy, 50); // dist 0
    const rig2 = makeRig();
    const wf = rig2.worldForCss(qx - 0.02, qy, 1);
    const wc = rig2.worldForCss(qx + 0.0, qy, 50);
    void wFarther; void wCloser;
    rig2.addRecord('obj', [
      makeAtom('obj', 'closer-deeper', wc.x, wc.y, wc.z),
      makeAtom('obj', 'farther-shallower', wf.x, wf.y, wf.z),
    ]);
    expect(rig2.adapter.findAtom({ cssX: qx, cssY: qy, maxDistance: 24 })?.atom.key).toBe('closer-deeper');

    // Equal depth & dist diff <= 0.01 across different cells -> lower original index wins.
    const rig3 = makeRig();
    const w0 = rig3.worldForCss(qx + 0.004, qy, 5); // index 0 in cell 1
    const w1 = rig3.worldForCss(qx - 0.006, qy, 5); // index 1 in cell 0 (slightly closer, diff 0.002 <= 0.01)
    rig3.addRecord('obj', [
      makeAtom('obj', 'index0-cell1', w0.x, w0.y, w0.z),
      makeAtom('obj', 'index1-cell0', w1.x, w1.y, w1.z),
    ]);
    const ref3 = referencePick(rig3.adapter, qx, qy, 24);
    expect(ref3?.atom.key).toBe('index0-cell1');
    expect(rig3.adapter.findAtom({ cssX: qx, cssY: qy, maxDistance: 24 })).toEqual(ref3);

    // Cross-record tie with equal distance & depth -> first record in Map insertion order wins.
    const rig4 = makeRig();
    const wr = rig4.worldForCss(30, 40, 5);
    rig4.addRecord('secondId', [makeAtom('secondId', 'rec-second', wr.x, wr.y, 5)]);
    // Same screen position via distinct depth? Use exact same world coords and depth -> exact tie.
    rig4.addRecord('firstId', [makeAtom('firstId', 'rec-first', wr.x, wr.y, 5)]);
    // Map order is insertion order: 'secondId' added first, must win both impls.
    expect(rig4.adapter.findAtom({ cssX: 30, cssY: 40 })?.atom.key).toBe('rec-second');
    expect(rig4.adapter.findAtom({ cssX: 30, cssY: 40 })).toEqual(referencePick(rig4.adapter, 30, 40, 24));
  });

  it('skips atoms behind camera (out[3] <= 0) and atoms where cam.project throws', () => {
    const rig = makeRig();
    const pBehind = rig.worldForCss(100, 100, BEHIND_Z);
    const pThrow = rig.worldForCss(100.5, 100, THROW_Z);
    const pValid = rig.worldForCss(104, 100, 7);
    rig.addRecord('obj', [
      makeAtom('obj', 'behind', pBehind.x, pBehind.y, pBehind.z),
      makeAtom('obj', 'throws', pThrow.x, pThrow.y, pThrow.z),
      makeAtom('obj', 'valid', pValid.x, pValid.y, pValid.z),
    ]);
    expect(rig.adapter.pickAtomAt(100, 100)?.key).toBe('valid');
    expect(rig.adapter.findAtom({ cssX: 100, cssY: 100 })).toEqual(referencePick(rig.adapter, 100, 100, 24));

    const onlyBad = makeRig();
    const wb = onlyBad.worldForCss(50, 50, BEHIND_Z);
    const wt = onlyBad.worldForCss(50, 50, THROW_Z);
    onlyBad.addRecord('obj', [makeAtom('obj', 'b', wb.x, wb.y, wb.z), makeAtom('obj', 't', wt.x, wt.y, wt.z)]);
    expect(onlyBad.adapter.pickAtomAt(50, 50)).toBeUndefined();
    // Cached result also undefined and no re-projection needed on stationary repeat.
    onlyBad.projectSpy.mockClear();
    expect(onlyBad.adapter.pickAtomAt(50, 50)).toBeUndefined();
    expect(onlyBad.projectSpy).toHaveBeenCalledTimes(0);
  });

  it('handles negative screen coordinates across negative grid cells without missing candidates', () => {
    const rig = makeRig();
    const atoms: AtomRecord[] = [];
    for (let i = 0; i < 60; i++) {
      const sx = -256 + (i % 10) * 53;
      const sy = -200 + Math.floor(i / 10) * 41;
      const w = rig.worldForCss(sx, sy, i + 1);
      atoms.push(makeAtom('obj', `neg${i}`, w.x, w.y, w.z));
    }
    rig.addRecord('obj', atoms);
    for (let qx = -260; qx <= -20; qx += 17) {
      for (let qy = -210; qy <= -20; qy += 19) {
        expect(rig.adapter.findAtom({ cssX: qx, cssY: qy, maxDistance: 24 })).toEqual(referencePick(rig.adapter, qx, qy, 24));
      }
    }
  });

  it('invalidates immediately on in-place camera matrix value mutation (same cam and array refs)', () => {
    const rig = makeRig();
    const w1 = rig.worldForCss(100, 100, 3);
    const w2 = rig.worldForCss(400, 300, 4);
    rig.addRecord('obj', [makeAtom('obj', 'a1', w1.x, w1.y, w1.z), makeAtom('obj', 'a2', w2.x, w2.y, w2.z)]);
    expect(rig.adapter.pickAtomAt(100, 100)?.key).toBe('a1');

    // Mutate translation element in place without changing array or camera reference.
    rig.projectionView[12] = 40; // shifts out[0] by +40
    rig.projectionView[13] = 20; // shifts out[1] by +20 (cssY shifts by -20)
    const movingFrame = captureCalls(rig, () => rig.adapter.pickAtomAt(140, 80));
    expect(movingFrame.calls).toBeGreaterThan(0); // re-projects fresh positions, never serves stale cache
    expect(movingFrame.result?.key).toBe('a1');
    expect(movingFrame.result).toEqual(referencePickAtomAt(rig.adapter, 140, 80));
    expect(rig.adapter.pickAtomAt(100, 100)?.key).not.toBe('a1');
    // Once camera holds still, cache refreshes and subsequent queries stop projecting.
    rig.adapter.pickAtomAt(140, 80);
    expect(captureCalls(rig, () => rig.adapter.pickAtomAt(140, 80)).calls).toBe(0);
    expect(captureCalls(rig, () => rig.adapter.pickAtomAt(140, 80)).result).toEqual(referencePickAtomAt(rig.adapter, 140, 80));
  });

  it('uses uncached fresh projection on every moving-camera frame and repopulates cache once camera settles', () => {
    const rig = makeRig();
    const w1 = rig.worldForCss(100, 100, 3);
    rig.addRecord('obj', [makeAtom('obj', 'a1', w1.x, w1.y, w1.z)]);
    expect(rig.adapter.pickAtomAt(100, 100)?.key).toBe('a1'); // cold build

    let shift = 0;
    for (let f = 1; f <= 12; f++) {
      shift += 7;
      rig.projectionView[12] = shift;
      const moved = captureCalls(rig, () => rig.adapter.pickAtomAt(100 + shift, 100));
      expect(moved.result?.key).toBe('a1');
      expect(moved.result).toEqual(referencePickAtomAt(rig.adapter, 100 + shift, 100));
      // Old screen position never returns stale coordinates during motion.
      expect(rig.adapter.pickAtomAt(100, 100)).toEqual(referencePickAtomAt(rig.adapter, 100, 100));
    }
    // Camera settles at last shift: cache repopulates once, then stationary hits cost 0 projections.
    rig.adapter.pickAtomAt(100 + shift, 100);
    expect(captureCalls(rig, () => rig.adapter.pickAtomAt(100 + shift, 100)).calls).toBe(0);
  });

  it('invalidates on viewport and canvas/container rect (sx, sy, offset) changes', () => {
    const rig = makeRig();
    const w = rig.worldForCss(200, 150, 5);
    rig.addRecord('obj', [makeAtom('obj', 'a', w.x, w.y, w.z)]);
    expect(rig.adapter.pickAtomAt(200, 150)?.key).toBe('a');

    // Change canvas CSS scale (sx changes from 1 to 1.25) and canvas offset.
    rig.canvasRect.width = 1000;
    rig.canvasRect.left = 50;
    // New cssX = 50 + (out0 - vp.x) * (1000/800) = 50 + 190 * 1.25 = 287.5.
    const resized = captureCalls(rig, () => rig.adapter.pickAtomAt(287.5, 150));
    expect(resized.calls).toBeGreaterThan(0); // invalidates immediately, fresh coordinates
    expect(resized.result?.key).toBe('a');
    expect(resized.result).toEqual(referencePickAtomAt(rig.adapter, 287.5, 150));

    // Mutate camera viewport width/height/x/y values while camera stays put afterwards.
    rig.cam.viewport.width = 1600;
    rig.cam.viewport.height = 900;
    rig.cam.viewport.x = 20;
    rig.cam.viewport.y = 10;
    const frame = (rig.adapter as any).getProjectionFrame();
    const projected = (rig.adapter as any).projectPointWithFrame(frame, w.x, w.y, w.z);
    const vpChanged = captureCalls(rig, () => rig.adapter.pickAtomAt(projected.x, projected.y));
    expect(vpChanged.result).toEqual(referencePickAtomAt(rig.adapter, projected.x, projected.y));
    expect(vpChanged.result?.key).toBe('a');
  });

  it('invalidates on object transform (applyTransformToAtoms new array) and record replacement/removal', async () => {
    const rig = makeRig();
    const wOld = rig.worldForCss(100, 100, 2);
    const atoms = [makeAtom('obj', 'a1', wOld.x, wOld.y, wOld.z), makeAtom('obj', 'a2', 50, 50, 2)];
    const record = rig.addRecord('obj', atoms);
    expect(rig.adapter.pickAtomAt(100, 100)?.key).toBe('a1');

    // 1. Copy-on-write atom transform applied in place onto same record object.
    const nextAtoms = applyTransformToAtoms(atoms, {
      rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
      translation: [30, 0, 0],
    });
    record.atoms = nextAtoms;
    // out0 = worldX + m12: new cssX of transformed atom: compute via reference/projectPointWithFrame.
    const frame = (rig.adapter as any).getProjectionFrame();
    const movedProj = (rig.adapter as any).projectPointWithFrame(frame, nextAtoms[0].x, nextAtoms[0].y, nextAtoms[0].z);
    expect(movedProj.x).not.toBeCloseTo(100, 3);
    expect(rig.adapter.pickAtomAt(movedProj.x, movedProj.y)?.key).toBe('a1');
    expect(rig.adapter.pickAtomAt(100, 100)?.key).not.toBe('a1');
    expect(rig.adapter.pickAtomAt(movedProj.x, movedProj.y)).toEqual(referencePickAtomAt(rig.adapter, movedProj.x, movedProj.y));

    // 2. In-place array replacement on record (e.g. structure filter/edit).
    record.atoms = nextAtoms.filter((a) => a.key !== 'a1');
    expect(rig.adapter.findAtom({ cssX: movedProj.x, cssY: movedProj.y, maxDistance: 50 })?.atom.key).not.toBe('a1');
    expect(rig.adapter.findAtom({ cssX: movedProj.x, cssY: movedProj.y, maxDistance: 50 })).toEqual(
      referencePick(rig.adapter, movedProj.x, movedProj.y, 50),
    );

    // 3. Same objectId reloaded as a brand-new record object (superpose/reload path).
    const wNew = rig.worldForCss(500, 400, 3);
    rig.addRecord('obj', [makeAtom('obj', 'reloaded-key', wNew.x, wNew.y, wNew.z)]);
    expect(rig.adapter.pickAtomAt(500, 400)?.key).toBe('reloaded-key');
    expect(rig.adapter.findAtom({ cssX: movedProj.x, cssY: movedProj.y, maxDistance: 10 })).toBeUndefined();

    // 4. Real removeObjectInternal with multiple records: removed object never picked.
    rig.addRecord('keep', [makeAtom('keep', 'keep-key', wNew.x, wNew.y, wNew.z)]); // identical spot -> tie with obj
    (rig.adapter as any).deleteRefs = vi.fn(async () => {});
    expect(rig.adapter.findAtom({ cssX: 500, cssY: 400 })?.hit.objectId).toBe('obj'); // obj inserted before keep
    await (rig.adapter as any).removeObjectInternal('obj');
    expect(rig.adapter.findAtom({ cssX: 500, cssY: 400 })?.hit.objectId).toBe('keep');
    expect(rig.adapter.findAtom({ cssX: 500, cssY: 400 })).toEqual(referencePick(rig.adapter, 500, 400, 24));

    // 5. Newly added object participates immediately and can beat existing cached object.
    const rigNew = makeRig();
    const wa = rigNew.worldForCss(300.5, 300, 10); // 0.5px from query
    const wb = rigNew.worldForCss(300, 300, 1); // exactly on query
    rigNew.addRecord('existing', [makeAtom('existing', 'old', wa.x, wa.y, wa.z)]);
    expect(rigNew.adapter.pickAtomAt(300, 300)?.key).toBe('old');
    rigNew.addRecord('added', [makeAtom('added', 'new-better', wb.x, wb.y, wb.z)]);
    expect(rigNew.adapter.pickAtomAt(300, 300)?.key).toBe('new-better');
    expect(rigNew.adapter.pickAtomAt(300, 300)).toEqual(referencePickAtomAt(rigNew.adapter, 300, 300));
  });
});
