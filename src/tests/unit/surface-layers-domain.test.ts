import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SURFACE_COLORING,
  LEGACY_SURFACE_LAYER_ID,
  combinedEsLayerId,
  combinedHydroLayerId,
  cloneSurfaceColoring,
  electrostaticsSurfaceLayers,
  emptySurfaceColoring,
  esLayerIdForObject,
  firstSurfaceLayer,
  hasSurfaceLayers,
  hydroLayerIdForObject,
  hydrophobicitySurfaceLayers,
  isSurfaceLayerRevisionCurrent,
  normalizeSurfaceColoring,
  orderedSurfaceLayers,
  removeObjectFromSurfaceColoring,
  surfaceLayerFieldKey,
  surfaceLayerFieldOwner,
  surfaceLayers,
  type ElectrostaticsSurfaceLayer,
  type HydrophobicitySurfaceLayer,
} from '@/domain/surfaceColoring';

const esLayer = (overrides: Partial<ElectrostaticsSurfaceLayer> = {}): ElectrostaticsSurfaceLayer => ({
  kind: 'electrostatics',
  layerId: 'es:objA',
  fieldKey: 'esg:keyA',
  objectIds: ['objA'],
  targetObjectId: 'objA',
  paletteId: 'red-white-blue',
  domain: [-8, 8],
  offset: 1.4,
  surfaceType: 'molecular-surface',
  probeRadius: 1.4,
  opacity: 0.85,
  visible: true,
  mode: 'independent',
  structureFingerprint: 'sha256:fpA',
  targetFingerprint: 'sha256:fpA',
  sourceKind: 'solver',
  ...overrides,
});

const hydroLayer = (
  overrides: Partial<HydrophobicitySurfaceLayer> = {},
): HydrophobicitySurfaceLayer => ({
  kind: 'hydrophobicity',
  layerId: 'hydro:mlp:objB',
  scaleId: 'mlp',
  paletteId: 'lipophilicity',
  domain: [-10, 10],
  objectIds: ['objB'],
  target: 'all',
  targetKeys: { objB: ['A:1:ALA:CA'] },
  fieldKey: 'mlp:keyB',
  surfaceType: 'molecular-surface',
  probeRadius: 1.4,
  opacity: 0.7,
  visible: true,
  mode: 'independent',
  ...overrides,
});

describe('per-layer surface domain schema and helpers', () => {
  it('produces empty canonical layer state and deterministic layerIds/owners', () => {
    expect(emptySurfaceColoring()).toEqual({ kind: 'layers', layers: {}, activeLayerId: null });
    expect(DEFAULT_SURFACE_COLORING).toEqual(emptySurfaceColoring());
    expect(normalizeSurfaceColoring({ kind: 'none' })).toEqual(emptySurfaceColoring());
    expect(normalizeSurfaceColoring(undefined)).toEqual(emptySurfaceColoring());
    expect(normalizeSurfaceColoring({ garbage: true })).toEqual(emptySurfaceColoring());
    expect(hasSurfaceLayers(emptySurfaceColoring())).toBe(false);

    expect(esLayerIdForObject('objA')).toBe('es:objA');
    expect(hydroLayerIdForObject('mlp', 'objB')).toBe('hydro:mlp:objB');
    expect(combinedEsLayerId(['objB', 'objA'])).toBe('es:combined:objA+objB');
    expect(combinedHydroLayerId('mlp', ['objB', 'objA'])).toBe('hydro:combined:mlp:objA+objB');
    expect(surfaceLayerFieldOwner('es:objA')).toBe('surface-layer:es:objA');
  });

  it('migrates legacy electrostatics single-slot state preserving visual and field fields', () => {
    const legacy = {
      kind: 'electrostatics',
      fieldKey: 'esg:legacy-field',
      objectIds: ['objA'],
      targetObjectId: 'objA',
      paletteId: 'blue-white-red',
      domain: [-4.5, 4.5],
      offset: 2.1,
      surfaceType: 'gaussian-surface',
      probeRadius: 1.6,
      opacity: 0.42,
      showLegend: false,
      structureFingerprint: 'sha256:legacyFp',
      targetFingerprint: 'sha256:legacyTargetFp',
      sourceKind: 'external-dx',
      solverUrl: 'http://127.0.0.1:8795',
      jobId: 'job-legacy-1',
    };
    const migrated = normalizeSurfaceColoring(legacy);
    expect(migrated.kind).toBe('layers');
    expect(Object.keys(migrated.layers)).toEqual([LEGACY_SURFACE_LAYER_ID]);
    const layer = migrated.layers[LEGACY_SURFACE_LAYER_ID] as ElectrostaticsSurfaceLayer;
    expect(layer.layerId).toBe(LEGACY_SURFACE_LAYER_ID);
    expect(layer.fieldKey).toBe('esg:legacy-field');
    expect(layer.paletteId).toBe('blue-white-red');
    expect(layer.domain).toEqual([-4.5, 4.5]);
    expect(layer.offset).toBe(2.1);
    expect(layer.surfaceType).toBe('gaussian-surface');
    expect(layer.probeRadius).toBe(1.6);
    expect(layer.opacity).toBe(0.42);
    expect(layer.showLegend).toBe(false);
    expect(layer.structureFingerprint).toBe('sha256:legacyFp');
    expect(layer.targetFingerprint).toBe('sha256:legacyTargetFp');
    expect(layer.sourceKind).toBe('external-dx');
    expect(layer.solverUrl).toBe('http://127.0.0.1:8795');
    expect(layer.jobId).toBe('job-legacy-1');
    expect(layer.visible).toBe(true);
    expect(migrated.activeLayerId).toBe(LEGACY_SURFACE_LAYER_ID);
    expect(surfaceLayerFieldKey(layer)).toBe('esg:legacy-field');
  });

  it('migrates legacy hydrophobicity single-slot state preserving targetKeys and scale', () => {
    const migrated = normalizeSurfaceColoring({
      kind: 'hydrophobicity',
      scaleId: 'mlp',
      paletteId: 'lipophilicity',
      domain: [-20, 20],
      objectIds: ['objB'],
      target: 'selection',
      targetKeys: { objB: ['k1', 'k2'] },
      fieldKey: 'mlp:legacyMlp',
      targetFingerprint: 'sha256:mlpFp',
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 0.55,
    });
    const layer = hydrophobicitySurfaceLayers(migrated)[0]!;
    expect(layer.layerId).toBe(LEGACY_SURFACE_LAYER_ID);
    expect(layer.scaleId).toBe('mlp');
    expect(layer.fieldKey).toBe('mlp:legacyMlp');
    expect(layer.target).toBe('selection');
    expect(layer.targetKeys).toEqual({ objB: ['k1', 'k2'] });
    expect(layer.opacity).toBe(0.55);
  });

  it('normalizes canonical map keys as layerId, picks active first and orders deterministically', () => {
    const a = esLayer({ layerId: 'wrong-id-a' });
    const b = hydroLayer({ layerId: 'hydro:mlp:objB', visible: false });
    const combined = esLayer({
      layerId: 'es:combined:objA+objB',
      mode: 'combined',
      objectIds: ['objA', 'objB'],
      participants: [
        { objectId: 'objA', revision: 2 },
        { objectId: 'objB', revision: 3 },
      ],
    });
    const sc = normalizeSurfaceColoring({
      kind: 'layers',
      activeLayerId: 'hydro:mlp:objB',
      layers: { 'es:objA': a, 'hydro:mlp:objB': b, 'es:combined:objA+objB': combined },
    });
    expect(Object.keys(sc.layers).sort()).toEqual(['es:combined:objA+objB', 'es:objA', 'hydro:mlp:objB']);
    expect(sc.layers['es:objA']!.layerId).toBe('es:objA');
    expect(orderedSurfaceLayers(sc).map((l) => l.layerId)).toEqual([
      'hydro:mlp:objB',
      'es:combined:objA+objB',
      'es:objA',
    ]);
    expect(electrostaticsSurfaceLayers(sc)).toHaveLength(2);
    expect(hydrophobicitySurfaceLayers(sc)).toHaveLength(1);
    expect(firstSurfaceLayer(sc, 'electrostatics')?.layerId).toBe('es:combined:objA+objB');
    expect(Object.keys(surfaceLayers(sc))).toHaveLength(3);

    // Invalid activeLayerId falls back to first sorted key; none if empty.
    const fallback = normalizeSurfaceColoring({
      kind: 'layers',
      activeLayerId: 'missing',
      layers: { 'es:objA': esLayer() },
    });
    expect(fallback.activeLayerId).toBe('es:objA');
    expect(emptySurfaceColoring().activeLayerId).toBeNull();
  });

  it('deep-clones layers so mutating clones never touches source', () => {
    const sc = normalizeSurfaceColoring({
      kind: 'layers',
      activeLayerId: 'hydro:mlp:objB',
      layers: {
        'hydro:mlp:objB': hydroLayer({ targetKeys: { objB: ['a', 'b'] } }),
      },
    });
    const copy = cloneSurfaceColoring(sc);
    const copyLayer = hydrophobicitySurfaceLayers(copy)[0]!;
    copyLayer.targetKeys.objB!.push('mutated');
    copyLayer.domain[0] = -999;
    const origLayer = hydrophobicitySurfaceLayers(sc)[0]!;
    expect(origLayer.targetKeys.objB).toEqual(['a', 'b']);
    expect(origLayer.domain).toEqual([-10, 10]);
  });

  it('tracks participant revision currency and removes object layers cleanly', () => {
    const l1 = esLayer({ participants: [{ objectId: 'objA', revision: 2 }] });
    const l2 = hydroLayer({ layerId: 'hydro:mlp:objB' });
    const combined = esLayer({
      layerId: 'es:combined:objA+objB',
      mode: 'combined',
      participants: [
        { objectId: 'objA', revision: 2 },
        { objectId: 'objB', revision: 3 },
      ],
    });
    const objects = [
      { id: 'objA', revision: 2 },
      { id: 'objB', revision: 3 },
    ];
    expect(isSurfaceLayerRevisionCurrent(objects, l1)).toBe(true);
    expect(isSurfaceLayerRevisionCurrent(objects, combined)).toBe(true);
    expect(isSurfaceLayerRevisionCurrent([{ id: 'objA', revision: 5 }, objects[1]!], combined)).toBe(false);
    expect(isSurfaceLayerRevisionCurrent([objects[0]!], combined)).toBe(false);

    const sc = normalizeSurfaceColoring({
      kind: 'layers',
      activeLayerId: 'es:objA',
      layers: { 'es:objA': l1, 'hydro:mlp:objB': l2, 'es:combined:objA+objB': combined },
    });
    const cleaned = removeObjectFromSurfaceColoring(sc, 'objA');
    expect(Object.keys(cleaned.layers)).toEqual(['hydro:mlp:objB']);
    expect(cleaned.activeLayerId).toBe('hydro:mlp:objB');
    const unchanged = removeObjectFromSurfaceColoring(cleaned, 'not-present');
    expect(unchanged.layers).toEqual(cleaned.layers);
  });
});
