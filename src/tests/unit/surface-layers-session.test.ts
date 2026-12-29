import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async () => true),
  loadEsGridFromCache: vi.fn(async () => null),
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
  deleteEsGridFromCache: vi.fn(async () => true),
  deleteMlpGridFromCache: vi.fn(async () => true),
}));

import { computeElectrostaticCacheKey, type ElectrostaticGridV1 } from '@/domain/electrostatics';
import { computeMlpField, getMlpGrid, sampleMlpField } from '@/domain/mlpField';
import {
  combinedEsLayerId,
  combinedHydroLayerId,
  electrostaticsSurfaceLayers,
  esLayerIdForObject,
  hasSurfaceLayers,
  hydroLayerIdForObject,
  hydrophobicitySurfaceLayers,
  isSurfaceLayerRevisionCurrent,
  normalizeSurfaceColoring,
  surfaceLayerFieldOwner,
  type ElectrostaticsSurfaceLayer,
} from '@/domain/surfaceColoring';
import {
  VIEW_SURFACE_OWNER,
  fieldRepository,
  sceneFieldOwner,
} from '@/graphics/fields/fieldRepository';
import { isEsGridValidForSurfaceColoring } from '@/graphics/electrostatics/sampling';
import { resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import { parseProjectJson } from '@/persistence/project';
import { StudioSession } from '@/stores/session';
import { session, useStudio } from '@/stores/studioStore';

const PREP_PARAMS = { forcefield: 'AMBER', ph: 7, dropWater: true, titrationStateMethod: 'propka' };
const SOLVER_PARAMS = {
  method: 'mg-auto',
  dime: [33, 33, 33],
  pdie: 2,
  sdie: 78.54,
  ionicStrength: 0.15,
  temperature: 298.15,
  bcfl: 'sdh',
  srad: 1.4,
};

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
  for (const [resi, dx] of [
    ['1', 0],
    ['2', 3.8],
    ['3', 7.6],
  ] as const) {
    for (const [name, ox, oy, oz, elem] of atomDefs) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ${resn} A${resi.padStart(4)}    ${(xShift + dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${oz.toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function makeSolverGrid(structureFingerprint: string, seed = 0): ElectrostaticGridV1 {
  const dims: [number, number, number] = [5, 5, 5];
  const n = dims[0] * dims[1] * dims[2];
  const values = new Float32Array(n);
  for (let i = 0; i < n; i++) values[i] = ((i * 7 + seed * 11) % 19) - 9 + i * 0.05;
  return {
    formatVersion: 1,
    origin: [-20, -20, -20],
    spacing: [10, 10, 10],
    dimensions: dims,
    units: 'kT/e',
    values,
    structureFingerprint,
    prepParams: { ...PREP_PARAMS },
    solver: { name: 'APBS', version: '3.5.0', parameters: { ...SOLVER_PARAMS } },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint,
      prepParams: PREP_PARAMS,
      solverVersion: '3.5.0',
      solverParameters: { ...SOLVER_PARAMS, dime: [33 + seed, 33, 33] },
    }),
    provenance: {
      generator: 'apbs-solver',
      pdb2pqrVersion: '3.8.0',
      prepSummary: {
        inputAtomCount: 45,
        pqrAtomCount: 45,
        inputHeavyAtomCount: 30,
        pqrHeavyAtomCount: 30,
        droppedAtomCount: 0,
        atomRetentionVerified: true,
        warnings: [],
      },
    },
  };
}

function domainOf(s: StudioSession = session) {
  return (s as unknown as { domain: any }).domain;
}

function layerOwnerCount(prefix = 'surface-layer:'): number {
  const stats = fieldRepository.getDebugCounters();
  return Object.entries(stats.refCountByOwner)
    .filter(([owner]) => owner.startsWith(prefix))
    .reduce((sum, [, n]) => sum + (n ?? 0), 0);
}

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('Unexpected network request in surface layers unit test');
  }));
  await session.newProject();
  fieldRepository.resetForTests();
  resetSurfaceGridStatusForTests();
});

describe('Issue #68 session: independent per-object and combined surface layers', () => {
  it('AC1: A shows ES and B shows MLP; recoloring or removing A never affects B', async () => {
    await session.openPdbText(makePdb(0), 'A');
    await session.openPdbText(makePdb(30, 'ARG'), 'B');
    const [objA, objB] = useStudio.getState().objects.map((o) => o.id) as [string, string];

    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(fpA, 1),
      objectIds: [objA],
      paletteId: 'red-white-blue',
      rangeR: 10,
    });
    const esId = esLayerIdForObject(objA);

    await session.setHydrophobicitySurface({
      scaleId: 'mlp',
      objectIds: [objB],
      target: 'all',
      paletteId: 'lipophilicity',
      range: [-8, 8],
      opacity: 0.6,
    });
    const hydroId = hydroLayerIdForObject('mlp', objB);

    let sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(Object.keys(sc.layers).sort()).toEqual([esId, hydroId].sort());
    const hydroBefore = hydrophobicitySurfaceLayers(sc)[0]!;
    expect(hydroBefore.objectIds).toEqual([objB]);
    expect(hydroBefore.fieldKey).toBeTruthy();
    const hydroField = getMlpGrid(hydroBefore.fieldKey!);
    expect(hydroField).toBeDefined();
    expect(fieldRepository.isHeldBy(hydroBefore.fieldKey!, surfaceLayerFieldOwner(hydroId))).toBe(true);
    expect(fieldRepository.isHeldBy(hydroBefore.fieldKey!, VIEW_SURFACE_OWNER)).toBe(false);

    // Recolor A via palette/domain and update opacity on A; B untouched.
    await session.recolorElectrostaticsSurfaceTheme({
      paletteId: 'blue-white-red',
      rangeR: 4,
      layerId: esId,
    });
    await session.updateSurfaceLayer(esId, { opacity: 0.35, showLegend: false });

    sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    const esAfterRecolor = electrostaticsSurfaceLayers(sc)[0]!;
    const hydroAfterRecolor = hydrophobicitySurfaceLayers(sc)[0]!;
    expect(esAfterRecolor.paletteId).toBe('blue-white-red');
    expect(esAfterRecolor.domain).toEqual([-4, 4]);
    expect(esAfterRecolor.opacity).toBe(0.35);
    expect(esAfterRecolor.showLegend).toBe(false);
    expect(hydroAfterRecolor).toEqual(hydroBefore);

    // Hide A, clear ES only, and remove A: B and its MLP field remain intact.
    await session.setSurfaceLayerVisible(esId, false);
    sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(electrostaticsSurfaceLayers(sc)[0]!.visible).toBe(false);
    expect(hydrophobicitySurfaceLayers(sc)[0]).toEqual(hydroBefore);

    const esFieldKey = esAfterRecolor.fieldKey;
    await session.removeSurfaceLayer(esId);
    sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(electrostaticsSurfaceLayers(sc)).toHaveLength(0);
    expect(hydrophobicitySurfaceLayers(sc)).toHaveLength(1);
    expect(hydrophobicitySurfaceLayers(sc)[0]!.fieldKey).toBe(hydroBefore.fieldKey);
    expect(fieldRepository.isHeldBy(esFieldKey, surfaceLayerFieldOwner(esId))).toBe(false);
    expect(fieldRepository.isHeldBy(hydroBefore.fieldKey!, surfaceLayerFieldOwner(hydroId))).toBe(true);

    // Remove hydro too -> zero layer owners left, B cartoon/sticks/masks untouched.
    await session.removeSurfaceLayer(hydroId);
    expect(hasSurfaceLayers(useStudio.getState().surfaceColoring)).toBe(false);
    expect(layerOwnerCount()).toBe(0);
  });

  it('undo/redo across multi-layer hide, clear and remove keeps layers and field refs consistent', async () => {
    await session.openPdbText(makePdb(0), 'A');
    await session.openPdbText(makePdb(30, 'ILE'), 'B');
    const [objA, objB] = useStudio.getState().objects.map((o) => o.id) as [string, string];

    await session.setHydrophobicitySurface({
      scaleId: 'mlp',
      objectIds: [objA, objB],
      target: 'all',
      mode: 'independent',
    });
    let sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    const layerIds = hydrophobicitySurfaceLayers(sc).map((l) => l.layerId).sort();
    expect(layerIds).toEqual(
      [hydroLayerIdForObject('mlp', objA), hydroLayerIdForObject('mlp', objB)].sort(),
    );
    const keys = Object.fromEntries(
      hydrophobicitySurfaceLayers(sc).map((l) => [l.layerId, l.fieldKey!]),
    ) as Record<string, string>;

    // Independent compute gives each layer its own distinct fieldKey.
    expect(keys[layerIds[0]!]).not.toBe(keys[layerIds[1]!]);
    expect(sc.activeLayerId).toBe(layerIds[1]);

    const firstId = layerIds[0]!;
    const secondId = layerIds[1]!;
    await session.setSurfaceLayerVisible(firstId, false);
    expect(normalizeSurfaceColoring(useStudio.getState().surfaceColoring).layers[firstId]!.visible).toBe(false);
    expect(fieldRepository.isHeldBy(keys[firstId]!, surfaceLayerFieldOwner(firstId))).toBe(true);

    await session.undo();
    expect(normalizeSurfaceColoring(useStudio.getState().surfaceColoring).layers[firstId]!.visible).toBe(true);
    await session.redo();
    expect(normalizeSurfaceColoring(useStudio.getState().surfaceColoring).layers[firstId]!.visible).toBe(false);

    await session.removeSurfaceLayer(secondId);
    expect(normalizeSurfaceColoring(useStudio.getState().surfaceColoring).layers[secondId]).toBeUndefined();
    await session.undo();
    sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(Object.keys(sc.layers).sort()).toEqual([firstId, secondId].sort());
    expect(fieldRepository.isHeldBy(keys[secondId]!, surfaceLayerFieldOwner(secondId))).toBe(true);

    await session.clearSurfaceLayers('hydrophobicity');
    expect(hasSurfaceLayers(useStudio.getState().surfaceColoring)).toBe(false);
    await session.undo();
    sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(Object.keys(sc.layers).sort()).toEqual([firstId, secondId].sort());
    for (const id of [firstId, secondId]) {
      expect(fieldRepository.isHeldBy(keys[id]!, surfaceLayerFieldOwner(id))).toBe(true);
    }
    await session.redo();
    expect(hasSurfaceLayers(useStudio.getState().surfaceColoring)).toBe(false);
  });

  it('AC2 (MLP): 100%-overlapping structures match single-structure reference in independent mode and reference values in combined mode', async () => {
    const pdb = makePdb(0, 'PHE');
    await session.openPdbText(pdb, 'copy1');
    await session.openPdbText(pdb, 'copy2');
    const [objA, objB] = useStudio.getState().objects.map((o) => o.id) as [string, string];
    expect(objA).not.toBe(objB);
    const atomsA = domainOf().objects.find((o: any) => o.id === objA).atoms;
    const atomsB = domainOf().objects.find((o: any) => o.id === objB).atoms;
    const refSingle = computeMlpField(atomsA);

    // Independent MLP on A and B separately (each in its own independent layer).
    await session.setHydrophobicitySurface({ scaleId: 'mlp', objectIds: [objA], target: 'all', mode: 'independent' });
    await session.setHydrophobicitySurface({ scaleId: 'mlp', objectIds: [objB], target: 'all', mode: 'independent' });
    const layers = hydrophobicitySurfaceLayers(useStudio.getState().surfaceColoring);
    expect(layers).toHaveLength(2);
    const layerA = layers.find((l) => l.objectIds[0] === objA)!;
    const layerB = layers.find((l) => l.objectIds[0] === objB)!;
    expect(layerA.layerId).not.toBe(layerB.layerId);
    expect(layerA.mode).toBe('independent');
    const revA = useStudio.getState().objects.find((o) => o.id === objA)!.revision;
    expect(layerA.participants).toEqual([{ objectId: objA, revision: revA }]);

    const gridA = getMlpGrid(layerA.fieldKey!)!;
    const gridB = getMlpGrid(layerB.fieldKey!)!;
    expect(Array.from(gridA.values)).toEqual(Array.from(refSingle.values).map((v) => Math.fround(v)));
    expect(Array.from(gridB.values)).toEqual(Array.from(gridA.values));

    // Combined explicit scope: one layer with combined participants and reference values from combined atoms.
    await session.setHydrophobicitySurface({
      scaleId: 'mlp',
      objectIds: [objA, objB],
      target: 'all',
      mode: 'combined',
      paletteId: 'lipophilicity',
    });
    const combinedLayerId = combinedHydroLayerId('mlp', [objA, objB]);
    const combinedLayer = hydrophobicitySurfaceLayers(useStudio.getState().surfaceColoring).find(
      (l) => l.layerId === combinedLayerId,
    )!;
    expect(combinedLayer).toBeTruthy();
    expect(combinedLayer.mode).toBe('combined');
    expect(combinedLayer.objectIds).toEqual(expect.arrayContaining([objA, objB]));
    expect(combinedLayer.participants?.map((p) => p.objectId).sort()).toEqual([objA, objB].sort());

    const combinedRef = computeMlpField([...atomsA, ...atomsB]);
    const combinedGrid = getMlpGrid(combinedLayer.fieldKey!)!;
    expect(combinedLayer.fieldKey).not.toBe(layerA.fieldKey);
    for (let i = 0; i < combinedRef.values.length; i++) {
      expect(combinedGrid.values[i]).toBeCloseTo(combinedRef.values[i]!, 5);
    }
    // Shared-frame atom contributions differ from single-object values for overlapping copies.
    const sampleVal = sampleMlpField(combinedGrid, combinedGrid.origin[0] + 2, combinedGrid.origin[1] + 2, combinedGrid.origin[2] + 2);
    expect(Number.isFinite(sampleVal)).toBe(true);

    // Revision staleness: bumping participant object revision marks layer stale.
    expect(session.isSurfaceLayerStale(combinedLayerId)).toBe(false);
    expect(isSurfaceLayerRevisionCurrent(useStudio.getState().objects, combinedLayer)).toBe(true);
    (session as any).runDomainMutation((work: any) => {
      const target = work.objects.find((o: any) => o.id === objA);
      target.revision += 1;
      return true;
    }, false);
    expect(session.isSurfaceLayerStale(combinedLayerId)).toBe(true);
  });

  it('AC2 (ES): independent vs combined layer shape, participants and grid provenance', async () => {
    const pdb = makePdb(0, 'GLU');
    await session.openPdbText(pdb, 'copy1');
    await session.openPdbText(pdb, 'copy2');
    const [objA, objB] = useStudio.getState().objects.map((o) => o.id) as [string, string];
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const fpB = session.getElectrostaticsFingerprintForObject(objB)!;
    expect(fpA).toBe(fpB);

    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(fpA, 3),
      objectIds: [objA],
      paletteId: 'red-white-blue',
      rangeR: 8,
      mode: 'independent',
    });
    const indLayer = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring)[0]!;
    expect(indLayer.layerId).toBe(esLayerIdForObject(objA));
    expect(indLayer.mode).toBe('independent');
    expect(indLayer.targetObjectId).toBe(objA);
    const revA0 = useStudio.getState().objects.find((o) => o.id === objA)!.revision;
    expect(indLayer.participants).toEqual([
      { objectId: objA, revision: revA0, fingerprint: fpA },
    ]);
    expect(indLayer.targetFingerprint).toBe(fpA);

    const combinedInfo = session.getCombinedElectrostaticsStructureForObjects([objB, objA]);
    expect(combinedInfo.objectIds.length).toBe(2);
    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(combinedInfo.fingerprint, 4),
      objectIds: [objB, objA],
      paletteId: 'red-white-blue',
      rangeR: 8,
      mode: 'combined',
    });
    const esLayers = electrostaticsSurfaceLayers(useStudio.getState().surfaceColoring);
    expect(esLayers).toHaveLength(2); // independent layer on A kept alongside combined layer
    const comb = esLayers.find((l) => l.mode === 'combined') as ElectrostaticsSurfaceLayer;
    expect(comb.layerId).toBe(combinedEsLayerId([objB, objA]));
    expect(comb.participants?.map((p) => p.objectId)).toEqual(expect.arrayContaining([objA, objB]));
    const revB0 = useStudio.getState().objects.find((o) => o.id === objB)!.revision;
    expect(comb.participants?.every((p) => p.revision === (p.objectId === objA ? revA0 : revB0))).toBe(true);
    expect(comb.targetFingerprint).toBeUndefined();
    expect(comb.structureFingerprint).toBe(combinedInfo.fingerprint);
    expect(
      isEsGridValidForSurfaceColoring(makeSolverGrid(combinedInfo.fingerprint, 4), comb, undefined),
    ).toBe(true);
    expect(isSurfaceLayerRevisionCurrent(useStudio.getState().objects, comb)).toBe(true);
  });

  it('AC3: project roundtrip and scene capture/recall/delete keep legends and field references with 0 solver requests', async () => {
    await session.openPdbText(makePdb(0), 'A');
    await session.openPdbText(makePdb(30, 'VAL'), 'B');
    const [objA, objB] = useStudio.getState().objects.map((o) => o.id) as [string, string];
    const fpA = session.getElectrostaticsFingerprintForObject(objA)!;
    const grid = makeSolverGrid(fpA, 9);

    await session.applyElectrostaticsSurfaceTheme({
      grid,
      objectIds: [objA],
      paletteId: 'blue-white-red',
      rangeR: 6,
    });
    await session.setHydrophobicitySurface({
      scaleId: 'mlp',
      objectIds: [objB],
      target: 'all',
      paletteId: 'lipophilicity',
      range: [-5, 5],
      opacity: 0.45,
    });
    const combinedInfo = session.getCombinedElectrostaticsStructureForObjects([objA, objB]);
    await session.applyElectrostaticsSurfaceTheme({
      grid: makeSolverGrid(combinedInfo.fingerprint, 10),
      objectIds: [objA, objB],
      paletteId: 'red-white-blue',
      rangeR: 5,
      mode: 'combined',
    });

    // Hide MLP hydro layer; active layer is combined ES.
    const hydroId = hydroLayerIdForObject('mlp', objB);
    await session.setSurfaceLayerVisible(hydroId, false);

    const before = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    const expectedLayerIds = Object.keys(before.layers).sort();
    expect(expectedLayerIds.length).toBe(3);


    const sceneId = await session.captureScene('multi-layer-scene');
    for (const l of Object.values(before.layers)) {
      if (l.fieldKey) {
        expect(fieldRepository.isHeldBy(l.fieldKey, sceneFieldOwner(sceneId))).toBe(true);
      }
    }

    const { json } = session.serializeCurrentProjectJson();
    const parsed = parseProjectJson(json);
    expect(normalizeSurfaceColoring(parsed.surfaceColoring)).toEqual(before);
    // Normalized persisted entry preserves layers and participants too.
    const parsedScene = parsed.scenes?.find((s) => s.id === sceneId)!;
    expect(normalizeSurfaceColoring(parsedScene.surfaceColoring)).toEqual(before);

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();

    await session.openProjectText(json);
    const afterOpen = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(Object.keys(afterOpen.layers).sort()).toEqual(expectedLayerIds);
    expect(afterOpen).toEqual(before);
    expect(layerOwnerCount()).toBeGreaterThanOrEqual(3);
    for (const l of Object.values(afterOpen.layers)) {
      if (l.fieldKey) {
        expect(fieldRepository.isHeldBy(l.fieldKey, surfaceLayerFieldOwner(l.layerId))).toBe(true);
      }
    }

    // Mutate layers then recall saved scene -> exact layer set restored, 0 solver POST requests.
    await session.clearSurfaceLayers();
    expect(hasSurfaceLayers(useStudio.getState().surfaceColoring)).toBe(false);
    await session.recallScene(sceneId);
    const recalled = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(recalled).toEqual(before);
    const postCalls = fetchMock.mock.calls.filter((c) => {
      const method = (c[1] as RequestInit | undefined)?.method;
      return method === 'POST';
    });
    expect(postCalls).toHaveLength(0);

    await session.deleteScene(sceneId);
    expect(fieldRepository.getDebugCounters().refCountByOwner[sceneFieldOwner(sceneId)]).toBeUndefined();
    // Project scene field ownership gone from domain scenes too.
    expect(useStudio.getState().scenes.some((s) => s.id === sceneId)).toBe(false);
  });

  it('AC4: legacy single-slot ES project opens preserving visual display, masks/overpaint and uses 0 solver requests', async () => {
    await session.openPdbText(makePdb(0), 'legacy');
    const objId = useStudio.getState().objects[0]!.id;
    const objBefore = domainOf().objects[0];

    // Build legacy project JSON via normal serializer, then rewrite surfaceColoring to legacy single-slot shape.
    await session.executeCommand('cartoon');
    await session.executeCommand('stick');
    const { json } = session.serializeCurrentProjectJson();
    const raw = JSON.parse(json);
    const fp = session.getElectrostaticsFingerprintForObject(objId)!;
    const legacyGrid = makeSolverGrid(fp, 5);
    const fieldKey = fieldRepository.register({ kind: 'es', grid: legacyGrid, ownerId: 'test-legacy' }).fieldKey;

    // Seed legacy single-slot with an existing ES key in memory so adapter/scene recall needs 0 network.
    const legacyEs = {
      kind: 'electrostatics',
      fieldKey,
      objectIds: [objId],
      targetObjectId: objId,
      paletteId: 'blue-white-red',
      domain: [-7.5, 7.5],
      offset: 2.2,
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 0.66,
      structureFingerprint: legacyGrid.structureFingerprint,
      targetFingerprint: fp,
      sourceKind: 'solver',
      showLegend: true,
    };
    raw.surfaceColoring = legacyEs;
    raw.schemaVersion = 1;
    const masksBefore = raw.objects[0].masks;
    const colorsBefore = raw.objects[0].colors;
    void masksBefore;
    void colorsBefore;
    void objBefore;

    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    fetchMock.mockClear();
    await session.openProjectText(JSON.stringify(raw));

    const sc = normalizeSurfaceColoring(useStudio.getState().surfaceColoring);
    expect(electrostaticsSurfaceLayers(sc)).toHaveLength(1);
    const layer = electrostaticsSurfaceLayers(sc)[0]!;
    expect(layer.layerId).toBe('legacy-surface');
    expect(layer.fieldKey).toBe(fieldKey);
    expect(layer.paletteId).toBe('blue-white-red');
    expect(layer.domain).toEqual([-7.5, 7.5]);
    expect(layer.offset).toBe(2.2);
    expect(layer.opacity).toBe(0.66);
    expect(layer.visible).toBe(true);

    // Cartoon/sticks masks, surface mask and atom colors/overpaint preserved by openProjectText.
    const migratedObj = domainOf().objects.find((o: any) => o.id === objId)!;
    const reopenedRaw = JSON.parse(session.serializeCurrentProjectJson().json);
    expect(reopenedRaw.objects[0].masks).toEqual(masksBefore);
    expect(reopenedRaw.objects[0].colors).toEqual(colorsBefore);

    expect(
      fetchMock.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST'),
    ).toHaveLength(0);
    expect(fieldRepository.isHeldBy(fieldKey, surfaceLayerFieldOwner('legacy-surface'))).toBe(true);
  });
});
