import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async () => true),
  loadEsGridFromCache: vi.fn(async () => null),
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
  deleteEsGridFromCache: vi.fn(async () => true),
  deleteMlpGridFromCache: vi.fn(async () => true),
}));

import { computeElectrostaticCacheKey, type ElectrostaticGridV1 } from '@/domain/electrostatics';
import { computeMlpField } from '@/domain/mlpField';
import { hydrophobicityStructureFingerprint } from '@/domain/hydrophobicityScales';
import { normalizeClipping } from '@/domain/clipping';
import {
  esLayerIdForObject,
  hydroLayerIdForObject,
} from '@/domain/surfaceColoring';
import { fieldRepository } from '@/graphics/fields/fieldRepository';
import { resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import { StudioSession } from '@/stores/session';
import type { ViewerPort } from '@/engine/types';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

const GOLDEN_PATH = new URL('./fixtures/surface-graphics-contract-golden.json', import.meta.url);

function makePdb(xShift: number, resn = 'ALA'): string {
  const rows: string[] = [];
  let serial = 1;
  const atomDefs = [
    ['N', 0, 0, 0, 'N'],
    ['CA', 1.5, 0, 0, 'C'],
    ['C', 2.5, 1.2, 0, 'C'],
    ['O', 3.5, 1.0, 0.4, 'O'],
    ['CB', 1.2, -1.5, 0.8, 'C'],
  ] as const;
  for (const [resi, dx] of [['1', 0], ['2', 3.8], ['3', 7.6]] as const) {
    for (const [name, ox, oy, oz, elem] of atomDefs) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ${resn} A${resi.padStart(4)}    ${(xShift + dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${oz.toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function makeExternalGrid(): ElectrostaticGridV1 {
  const prepParams = { source: 'contract-dx' };
  const solverParameters = {};
  return {
    formatVersion: 1,
    origin: [-20, -20, -20],
    spacing: [10, 10, 10],
    dimensions: [4, 4, 4],
    units: 'kT/e',
    values: Array.from({ length: 64 }, (_, i) => (i % 9) - 4 + i * 0.02),
    structureFingerprint: 'sha256:external-contract-grid',
    prepParams,
    solver: { name: 'external-dx' as any, version: '1.0', parameters: solverParameters },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint: 'sha256:external-contract-grid',
      prepParams,
      solverVersion: '1.0',
      solverParameters,
    }),
    provenance: {
      generator: 'external-openDx-import',
      pdb2pqrVersion: '',
      prepSummary: { inputAtomCount: 30, outputAtomCount: 30, droppedWaterCount: 0 },
    },
  } as unknown as ElectrostaticGridV1;
}

function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (key === 'createdAt' || key === 'timestamp') continue;
      const v = clean((value as Record<string, unknown>)[key]);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
  return value;
}

function domainSnapshot(session: StudioSession): Record<string, unknown> {
  const s = session as any;
  const domain = s.domain;
  const raw = JSON.parse(session.serializeCurrentProjectJson().json);
  return clean({
    surfaceColoring: domain.surfaceColoring,
    fieldReports: domain.fieldReports ?? {},
    graphics: domain.graphics,
    lighting: domain.lighting,
    cameraMode: domain.cameraMode,
    clipping: domain.clipping,
    scenes: (domain.scenes ?? []).map((scene: any) => ({
      id: scene.id,
      name: scene.name,
      surfaceColoring: scene.surfaceColoring,
      clipping: scene.clipping,
    })),
    objects: raw.objects.map((obj: any) => {
      const { sourceText: _src, ...rest } = obj;
      return rest;
    }),
    undoLength: s.undoStack.length,
    redoLength: s.redoStack.length,
    canUndo: session.getView().canUndo,
    canRedo: session.getView().canRedo,
  }) as Record<string, unknown>;
}

async function runDomainSequence(): Promise<{ stages: Record<string, unknown>; legacyJson: string }> {
  const session = new StudioSession();
  const stages: Record<string, unknown> = {};
  await session.openPdbText(makePdb(0, 'ILE'), 'alpha');
  await session.openPdbText(makePdb(12, 'TRP'), 'beta');
  const domain = (session as any).domain;
  const objA: string = domain.objects[0].id;
  const objB: string = domain.objects[1].id;

  const grid = makeExternalGrid();
  await session.applyElectrostaticsSurfaceTheme({
    grid,
    objectIds: [objA],
    paletteId: 'red-white-blue',
    rangeR: 5.5,
    offset: 1.7,
    sourceKind: 'external-dx',
  });
  await session.recolorElectrostaticsSurfaceTheme({ paletteId: 'blue-white-red', rangeR: 7.25 });
  stages.esApplied = domainSnapshot(session);

  const secondEsId = esLayerIdForObject(objB);
  await session.applyElectrostaticsSurfaceTheme({
    grid: { ...grid, values: [...(grid.values as number[])].reverse() } as ElectrostaticGridV1,
    objectIds: [objB],
    paletteId: 'gold-teal' as any,
    rangeR: 4,
    sourceKind: 'external-dx',
  });
  await session.setSurfaceLayerVisible(secondEsId, false);
  await session.setSurfaceLayerActive(esLayerIdForObject(objA));
  await session.updateSurfaceLayer(esLayerIdForObject(objA), {
    opacity: 0.45,
    domain: [-3.5, 4.5],
    showLegend: false,
  });

  await session.setHydrophobicitySurface({
    scaleId: 'kyte-doolittle-1982',
    paletteId: 'gold-teal',
    range: [-3.5, 3.5],
    target: 'all',
    objectIds: [objB],
    opacity: 0.65,
  });

  const targetObj = (session as any).domain.objects.find((o: any) => o.id === objA)!;
  const mlpAtoms = targetObj.atoms.filter((a: any) => a.isPolymer && !a.isSolvent);
  const field = computeMlpField(mlpAtoms);
  session.commitMlpFieldResult(field, {
    jobId: 'mlp-job-contract',
    scaleId: 'mlp',
    paletteId: 'lipophilicity',
    range: [-10, 10],
    objectIds: [objA],
    target: 'all',
    targetKeys: { [objA]: mlpAtoms.map((a: any) => a.key) },
    targetFingerprint: hydrophobicityStructureFingerprint(mlpAtoms),
    surfaceType: 'gaussian-surface',
    probeRadius: 1.6,
    opacity: 0.72,
    showLegend: true,
    layerId: hydroLayerIdForObject('mlp', objA),
  });
  await session.recolorHydrophobicitySurface({ paletteId: 'blue-red', range: [-8, 8], opacity: 0.88 });
  stages.layersApplied = domainSnapshot(session);

  await session.setClipping({ enabled: true, mode: 'slab', near: 6.25, far: 24.5, nearActive: true, farActive: true });
  await session.previewClipping(normalizeClipping({ enabled: true, mode: 'slab', near: 9, far: 20 }));
  await session.cancelClippingPreview();
  session.applyLegacyGraphicsPreset('classic');
  session.applyGraphicsPreset('chimerax-soft');
  session.updateGraphicsSettings({
    background: { color: '#123456' },
    camera: { projection: 'orthographic' },
    effects: { depthOfField: { enabled: true } },
  });
  const sceneId = await session.captureScene('contract-scene');
  stages.graphicsClipScene = domainSnapshot(session);

  await session.clearSurfaceLayers();
  await session.setClipping({ enabled: false, mode: 'slab', near: 1, far: 50 });
  stages.mutated = domainSnapshot(session);

  await session.recallScene(sceneId);
  stages.recalled = domainSnapshot(session);
  await session.undo();
  stages.undone = domainSnapshot(session);
  await session.redo();
  stages.redone = domainSnapshot(session);

  await session.updateSurfaceLayer(esLayerIdForObject(objA), { visible: false });
  await session.setElectrostaticsSurfaceLegendVisible(true, esLayerIdForObject(objA));
  stages.toggled = domainSnapshot(session);

  const raw = JSON.parse(session.serializeCurrentProjectJson().json);
  const esLayer = normalizeLayerForLegacy(raw.surfaceColoring, esLayerIdForObject(objA));
  raw.schemaVersion = 1;
  raw.surfaceColoring = esLayer;
  return { stages, legacyJson: JSON.stringify(raw) };
}

function normalizeLayerForLegacy(sc: any, preferredId: string) {
  const l = sc.layers[preferredId] ?? Object.values(sc.layers).find((x: any) => x.kind === 'electrostatics') as any;
  const { layerId: _id, mode: _m, participants: _p, ...rest } = l;
  return rest;
}

async function loadLegacy(json: string): Promise<Record<string, unknown>> {
  const s = new StudioSession();
  await s.openProjectText(json);
  return domainSnapshot(s);
}

function makeFakeViewer() {
  const target: Record<string, unknown> = {
    mount: vi.fn(async () => {}),
    unmount: vi.fn(async () => {}),
    project: vi.fn(),
    previewClipping: vi.fn(async () => ({ ok: true, committed: false })),
    commitClippingNow: vi.fn(async () => ({ ok: true, committed: true })),
    cancelClippingPreview: vi.fn(async () => ({ ok: true })),
  };
  const viewer = new Proxy(target, {
    get(obj, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop in obj) return obj[prop];
      if (prop === 'then') return undefined;
      return () => undefined;
    },
  }) as unknown as ViewerPort;
  return { viewer, target };
}

describe('surface / graphics / clipping command & render contract (#72)', () => {
  beforeEach(() => {
    fieldRepository.resetForTests();
    resetSurfaceGridStatusForTests();
  });
  afterEach(() => {
    fieldRepository.resetForTests();
  });

  it('produces deterministic domain snapshots matching the pre-refactor golden and loads legacy schemaVersion 1 projects', async () => {
    const runA = await runDomainSequence();
    const runB = await runDomainSequence();
    const legacyA = await loadLegacy(runA.legacyJson);
    const legacyB = await loadLegacy(runB.legacyJson);
    const observed = clean({ stages: runA.stages, legacyLoaded: legacyA });
    expect(observed).toEqual(clean({ stages: runB.stages, legacyLoaded: legacyB }));

    if (process.env.WRITE_CONTRACT_GOLDEN === '1') {
      writeFileSync(GOLDEN_PATH, JSON.stringify(observed, null, 2) + '\n');
    }
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
    expect(observed).toEqual({ legacyLoaded: golden.legacyLoaded, stages: golden.stages });

    // Legacy single-slot migration keeps layer parameters and object masks/colors.
    expect(Object.keys((legacyA as any).surfaceColoring.layers)).toEqual(['legacy-surface']);
    expect((legacyA as any).surfaceColoring.layers['legacy-surface'].paletteId).toBe('blue-white-red');
    expect((legacyA as any).surfaceColoring.layers['legacy-surface'].visible).toBe(false);
  });

  it('keeps clipping preview separate from commit/undo and forwards exact settings to the viewer', async () => {
    const fake = makeFakeViewer();
    const session = new StudioSession({ createViewer: async () => fake.viewer });
    await session.mountViewer({} as HTMLElement);
    try {
      await session.setClipping({ enabled: true, mode: 'slab', near: 5, far: 15, nearActive: true, farActive: true });
      const before = session.getView().clipping;
      const undoBefore = (session as any).undoStack.length;
      await session.previewClipping({ enabled: true, mode: 'slab', near: 8, far: 15, nearActive: true, farActive: true });
      expect(session.getView().clipping).toEqual(before);
      expect((session as any).undoStack.length).toBe(undoBefore);
      await session.cancelClippingPreview();
      expect(fake.target.cancelClippingPreview).toHaveBeenCalled();
      await session.setClipping({ enabled: true, mode: 'slab', near: 11, far: 19, nearActive: true, farActive: true });
      expect(fake.target.commitClippingNow).toHaveBeenLastCalledWith(
        expect.objectContaining({ near: 11, far: 19, enabled: true }),
      );
      await session.undo();
      expect(session.getView().clipping).toEqual(before);
    } finally {
      session.unmountViewer();
    }
  });

  it('emits the same Mol* surface node operation sequence and refs as baseline', async () => {
    const f = makeAdapterFixture();
    const objId = '1hsg';
    addRecord(f.adapter, objId, [
      { ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
      { ...atom('A:1:ILE:CB', '1', 1.5, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
    ]);
    const esLayer = {
      kind: 'electrostatics',
      layerId: 'es:1hsg',
      fieldKey: 'es-field-contract',
      objectIds: [objId],
      targetObjectId: objId,
      paletteId: 'red-white-blue',
      domain: [-5, 5],
      offset: 1.4,
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 0.9,
      visible: true,
      mode: 'independent',
      structureFingerprint: 'sha256:es-contract',
      sourceKind: 'external-dx',
    };
    (f.adapter as any).surfaceColoring = {
      kind: 'layers',
      activeLayerId: esLayer.layerId,
      layers: { [esLayer.layerId]: esLayer },
    };

    const ops: any[] = [];
    const origBuild = f.plugin.state.data.build;
    f.plugin.state.data.build = () => {
      const b = origBuild();
      let cur = '';
      const proxy: any = {
        to(ref: string) { cur = ref; b.to(ref); return proxy; },
        apply(_tr: any, params: any, opts?: { ref?: string }) {
          if (opts?.ref) cur = opts.ref;
          ops.push({ op: 'apply', ref: opts?.ref ?? null, params: clean(params) });
          b.apply(_tr, params, opts);
          return proxy;
        },
        update(fnOrObj: any) {
          const cell = f.plugin.state.data.cells.get(cur);
          const next = typeof fnOrObj === 'function' ? fnOrObj(cell?.transform?.params ?? {}) : fnOrObj;
          ops.push({ op: 'update', ref: cur, params: clean(next) });
          b.update(fnOrObj);
          return proxy;
        },
        delete(ref: string) { ops.push({ op: 'delete', ref }); b.delete(ref); return proxy; },
        commit() { ops.push({ op: 'commit' }); return b.commit(); },
      };
      return proxy;
    };

    const { electrostaticGridStore } = await import('@/graphics/electrostatics/sampling');
    electrostaticGridStore.put({
      formatVersion: 1,
      origin: [-5, -5, -5],
      spacing: [5, 5, 5],
      dimensions: [2, 2, 2],
      units: 'kT/e',
      values: [1, 2, 3, 4, 5, 6, 7, 8],
      structureFingerprint: 'sha256:es-contract',
      prepParams: {},
      solver: { name: 'external-dx' as any, version: '1', parameters: {} },
      createdAt: '2026-01-01T00:00:00Z',
      cacheKey: 'contract-es-cache',
    });

    const proj: any = {
      objects: [{ objectId: objId, visible: true }],
      overlays: [],
      measurements: [],
      background: '#ffffff',
      lighting: 'classic',
      clipping: { enabled: false, mode: 'slab', near: 10, far: 30 },
      cameraMode: 'perspective',
      stickRadius: 0.2,
      surfaceColoring: (f.adapter as any).surfaceColoring,
    };
    await (f.adapter as any).syncSurfaceColoring(proj);
    ops.length = 0;
    (f.adapter as any).surfaceColoring = {
      ...(f.adapter as any).surfaceColoring,
      layers: { [esLayer.layerId]: { ...esLayer, opacity: 0.5, paletteId: 'blue-white-red' } },
    };
    await (f.adapter as any).syncSurfaceColoring(proj);
    ops.push({ op: 'snapshot' });
    for (const [key, node] of ((f.adapter as any).coloringNodes as Map<string, any>).entries()) {
      ops.push({ key, value: clean(node), params: clean(f.plugin.state.data.cells.get(node.repRef)?.transform?.params) });
    }
    await (f.adapter as any).syncSurfaceColoring({ ...proj, objects: [] });
    ops.push({ op: 'afterRemove', keys: [...(f.adapter as any).coloringNodes.keys()] });

    const observed = clean(ops);
    if (process.env.WRITE_CONTRACT_GOLDEN === '1') {
      writeFileSync(GOLDEN_PATH, JSON.stringify({ ...(JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'))), renderOps: observed }, null, 2) + '\n');
    }
    const golden = JSON.parse(readFileSync(GOLDEN_PATH, 'utf8'));
    expect(observed).toEqual(golden.renderOps);
  });
});
