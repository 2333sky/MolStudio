import { afterEach, describe, expect, it } from 'vitest';

import { computeMlpField, putMlpGrid } from '@/domain/mlpField';
import type { ElectrostaticGridV1 } from '@/domain/electrostatics';
import {
  esLayerIdForObject,
  hydroLayerIdForObject,
  normalizeSurfaceColoring,
  surfaceLayerFieldOwner,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
} from '@/domain/surfaceColoring';
import {
  VIEW_ADAPTER_SURFACE_OWNER,
  fieldRepository,
} from '@/graphics/fields/fieldRepository';
import { electrostaticGridStore } from '@/graphics/electrostatics/sampling';
import { HYDROPHOBICITY_MLP_THEME_NAME } from '@/graphics/surfaceProperties/hydrophobicity/colorThemes';
import { ELECTROSTATICS_THEME_NAME } from '@/graphics/electrostatics/theme';
import { addRecord, atom, makeAdapterFixture, type AdapterFixture } from './adapter-harness';

const OBJ_A = 'objA';
const OBJ_B = 'objB';
const LAYER_ES_A = esLayerIdForObject(OBJ_A);
const LAYER_MLP_B = hydroLayerIdForObject('mlp', OBJ_B);

function repRef(objectId: string, layerId: string): string {
  return `ms/proj/${objectId}/surface-coloring/${encodeURIComponent(layerId)}/rep`;
}

function makeGrid(fp: string): ElectrostaticGridV1 {
  return {
    formatVersion: 1,
    origin: [-5, -5, -5],
    spacing: [5, 5, 5],
    dimensions: [2, 2, 2],
    units: 'kT/e',
    values: [-2, -1, 0, 1, 1, 2, 3, 4],
    structureFingerprint: fp,
    prepParams: {},
    solver: { name: 'APBS', version: '3.5.0', parameters: {} },
    createdAt: '2026-01-01T00:00:00Z',
    cacheKey: `ck-${fp}`,
  };
}

function seedObjects(f: AdapterFixture) {
  const atomsA = [
    { ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
    { ...atom('A:1:ILE:CB', '1', 1.5, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
    { ...atom('A:2:ARG:CA', '2', 4, 0, 0), resn: 'ARG', isPolymer: true, isSolvent: false },
  ];
  const atomsB = [
    { ...atom('A:1:PHE:CA', '1', 0.5, 0, 0), resn: 'PHE', isPolymer: true, isSolvent: false },
    { ...atom('A:1:PHE:CB', '1', 1.2, 1.2, 0), resn: 'PHE', isPolymer: true, isSolvent: false },
    { ...atom('A:2:TRP:CA', '2', 3.5, 0.5, 0), resn: 'TRP', isPolymer: true, isSolvent: false },
  ];
  addRecord(f.adapter, OBJ_A, atomsA);
  addRecord(f.adapter, OBJ_B, atomsB);

  // Domain-owned rep that must never be deleted by per-layer sync.
  for (const id of [OBJ_A, OBJ_B]) {
    f.plugin.state.data.cells.set(`ms/proj/${id}/rep/surface`, {
      transform: {
        ref: `ms/proj/${id}/rep/surface`,
        params: {
          type: { name: 'molecular-surface', params: {} },
          colorTheme: { name: 'uniform', params: { value: 0x336699 } },
        },
      },
    });
  }
  return { atomsA, atomsB };
}

function esLayerA(fieldKey: string, fp: string, overrides: Partial<ElectrostaticsSurfaceLayer> = {}): ElectrostaticsSurfaceLayer {
  return {
    kind: 'electrostatics',
    layerId: LAYER_ES_A,
    fieldKey,
    objectIds: [OBJ_A],
    targetObjectId: OBJ_A,
    paletteId: 'red-white-blue',
    domain: [-6, 6],
    offset: 1.4,
    surfaceType: 'molecular-surface',
    probeRadius: 1.4,
    opacity: 0.9,
    visible: true,
    mode: 'independent',
    structureFingerprint: fp,
    sourceKind: 'solver',
    ...overrides,
  };
}

function hydroLayerB(atomsB: any[], overrides: Partial<HydrophobicitySurfaceLayer> = {}): HydrophobicitySurfaceLayer {
  const fieldKey = putMlpGrid(computeMlpField(atomsB));
  return {
    kind: 'hydrophobicity',
    layerId: LAYER_MLP_B,
    scaleId: 'mlp',
    paletteId: 'lipophilicity',
    domain: [-12, 12],
    objectIds: [OBJ_B],
    target: 'all',
    targetKeys: { [OBJ_B]: atomsB.map((a) => a.key) },
    fieldKey,
    surfaceType: 'molecular-surface',
    probeRadius: 1.4,
    opacity: 0.75,
    visible: true,
    mode: 'independent',
    ...overrides,
  };
}

function stateOf(layers: Array<ElectrostaticsSurfaceLayer | HydrophobicitySurfaceLayer>, active?: string) {
  return normalizeSurfaceColoring({
    kind: 'layers',
    activeLayerId: active ?? layers[0]?.layerId ?? null,
    layers: Object.fromEntries(layers.map((l) => [l.layerId, l])),
  });
}

function projFor(ids: string[]): any {
  return {
    objects: ids.map((objectId) => ({ objectId, visible: true })),
    overlays: [],
    measurements: [],
    background: '#ffffff',
    lighting: 'classic',
    clipping: { enabled: false, mode: 'slab', near: 10, far: 30 },
    cameraMode: 'perspective',
    stickRadius: 0.2,
  };
}

async function sync(f: AdapterFixture, state: unknown, ids = [OBJ_A, OBJ_B]) {
  (f.adapter as any).surfaceColoring = state;
  await (f.adapter as any).syncSurfaceColoring(projFor(ids));
}

afterEach(() => {
  fieldRepository.resetForTests();
});

describe('adapter per-layer Mol* nodes and field refs (Issue #68)', () => {
  it('mounts independent ES on A and MLP on B under distinct layer refs; recolor/hide/remove A never touches B', async () => {
    const f = makeAdapterFixture();
    const { atomsB } = seedObjects(f);
    const fp = 'sha256:es-grid-A';
    const esGrid = makeGrid(fp);
    const esKey = fieldRepository.register({ kind: 'es', grid: esGrid }).fieldKey;
    electrostaticGridStore.put(esGrid);
    const es = esLayerA(esKey, fp);
    const hydro = hydroLayerB(atomsB);

    await sync(f, stateOf([es, hydro]));

    const esRep = repRef(OBJ_A, LAYER_ES_A);
    const hydroRep = repRef(OBJ_B, LAYER_MLP_B);
    expect(esRep).toBe(`ms/proj/${OBJ_A}/surface-coloring/es%3A${OBJ_A}/rep`);
    expect(f.plugin.state.data.cells.get(esRep)).toBeDefined();
    expect(f.plugin.state.data.cells.get(hydroRep)).toBeDefined();
    expect(f.plugin.state.data.cells.get(esRep).transform.params.colorTheme.name).toBe(ELECTROSTATICS_THEME_NAME);
    expect(f.plugin.state.data.cells.get(hydroRep).transform.params.colorTheme.name).toBe(HYDROPHOBICITY_MLP_THEME_NAME);
    expect(f.plugin.state.data.cells.get(`ms/proj/${OBJ_A}/rep/surface`)).toBeDefined();
    expect(f.plugin.state.data.cells.get(`ms/proj/${OBJ_B}/rep/surface`)).toBeDefined();

    // Adapter field ownership pins both active fields without touching per-layer session owners.
    expect(fieldRepository.isHeldBy(esKey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(true);
    expect(fieldRepository.isHeldBy(hydro.fieldKey!, VIEW_ADAPTER_SURFACE_OWNER)).toBe(true);
    expect(fieldRepository.isHeldBy(esKey, surfaceLayerFieldOwner(LAYER_ES_A))).toBe(false);

    const esCellBefore = f.plugin.state.data.cells.get(esRep);
    const hydroCellBefore = f.plugin.state.data.cells.get(hydroRep);
    const hydroParamsBefore = hydroCellBefore.transform.params.colorTheme.params;

    // Recolor ES on A in place: same cell identity, B theme params identical by reference.
    const esRecolored = esLayerA(esKey, fp, { paletteId: 'blue-white-red', domain: [-3, 3] });
    await sync(f, stateOf([esRecolored, hydro]));
    expect(f.deleted).not.toContain(esRep);
    expect(f.plugin.state.data.cells.get(esRep).transform.params.colorTheme.params.paletteId).toBe('blue-white-red');
    expect(f.plugin.state.data.cells.get(hydroRep)).toBe(hydroCellBefore);
    expect(f.plugin.state.data.cells.get(hydroRep).transform.params.colorTheme.params).toBe(hydroParamsBefore);
    expect(f.deleted).not.toContain(esRep);

    // Hide A layer -> only A rep is removed; B stays. Re-show -> A rep comes back with same fieldKey.
    await sync(f, stateOf([esLayerA(esKey, fp, { paletteId: 'blue-white-red', visible: false }), hydro]));
    expect(f.plugin.state.data.cells.get(esRep)).toBeUndefined();
    expect(f.plugin.state.data.cells.get(hydroRep)).toBeDefined();

    await sync(f, stateOf([esLayerA(esKey, fp, { paletteId: 'blue-white-red' }), hydro]));
    expect(f.plugin.state.data.cells.get(esRep)).toBeDefined();
    expect(f.plugin.state.data.cells.get(esRep).transform.params.colorTheme.params.fieldKey).toBe(esKey);

    // Remove A layer -> A rep/comp gone, adapter no longer pins A fieldKey, still pins B fieldKey.
    await sync(f, stateOf([hydro]));
    expect(f.plugin.state.data.cells.get(esRep)).toBeUndefined();
    expect(f.plugin.state.data.cells.get(repRef(OBJ_A, LAYER_ES_A).replace('/rep', '/comp'))).toBeUndefined();
    expect(f.plugin.state.data.cells.get(hydroRep)).toBe(hydroCellBefore);
    expect(fieldRepository.isHeldBy(esKey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
    expect(fieldRepository.isHeldBy(hydro.fieldKey!, VIEW_ADAPTER_SURFACE_OWNER)).toBe(true);
    expect(f.plugin.state.data.cells.get(`ms/proj/${OBJ_A}/rep/surface`)).toBeDefined();
  });

  it('supports two layers on the SAME object via distinct layerIds and cleans up all on clear/unmount', async () => {
    const f = makeAdapterFixture();
    const { atomsA } = seedObjects(f);
    const fp = 'sha256:same-obj-grid';
    const esGrid = makeGrid(fp);
    const esKey = fieldRepository.register({ kind: 'es', grid: esGrid }).fieldKey;
    electrostaticGridStore.put(esGrid);
    const mlpField = computeMlpField(atomsA);
    const mlpKey = putMlpGrid(mlpField);
    const esOnA = esLayerA(esKey, fp);
    const mlpOnA: HydrophobicitySurfaceLayer = {
      ...hydroLayerB(atomsA),
      layerId: hydroLayerIdForObject('mlp', OBJ_A),
      objectIds: [OBJ_A],
      targetKeys: { [OBJ_A]: atomsA.map((a) => a.key) },
      fieldKey: mlpKey,
    };

    await sync(f, stateOf([esOnA, mlpOnA]), [OBJ_A]);
    const rep1 = repRef(OBJ_A, esOnA.layerId);
    const rep2 = repRef(OBJ_A, mlpOnA.layerId);
    expect(rep1).not.toBe(rep2);
    expect(f.plugin.state.data.cells.get(rep1)).toBeDefined();
    expect(f.plugin.state.data.cells.get(rep2)).toBeDefined();

    await sync(f, stateOf([]), [OBJ_A]);
    expect(f.plugin.state.data.cells.get(rep1)).toBeUndefined();
    expect(f.plugin.state.data.cells.get(rep2)).toBeUndefined();
    expect(fieldRepository.isHeldBy(esKey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
    expect(fieldRepository.isHeldBy(mlpKey, VIEW_ADAPTER_SURFACE_OWNER)).toBe(false);
  });
});
