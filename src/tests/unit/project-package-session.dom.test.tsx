/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const idb = vi.hoisted(() => ({
  es: new Map<string, unknown>(),
  mlp: new Map<string, unknown>(),
}));

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async (key: string, grid: any, meta?: any) => {
    idb.es.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      meta,
      grid: { ...grid, values: Array.from(grid.values as ArrayLike<number>) },
    });
    return true;
  }),
  loadEsGridFromCache: vi.fn(async (key: string) => {
    const e = idb.es.get(key) as any;
    return e ? { ...e, grid: { ...e.grid, values: new Float32Array(e.grid.values) } } : null;
  }),
  saveMlpGridToCache: vi.fn(async (key: string, field: any) => {
    idb.mlp.set(key, {
      key,
      savedAt: '2026-01-01T00:00:00.000Z',
      origin: [...field.origin],
      spacing: field.spacing,
      dimensions: [...field.dimensions],
      values: Array.from(field.values as ArrayLike<number>),
    });
    return true;
  }),
  loadMlpGridFromCache: vi.fn(async (key: string) => {
    const e = idb.mlp.get(key) as any;
    return e
      ? { ...e, origin: [...e.origin], dimensions: [...e.dimensions], values: new Float32Array(e.values) }
      : null;
  }),
  deleteEsGridFromCache: vi.fn(async (key: string) => idb.es.delete(key)),
  deleteMlpGridFromCache: vi.fn(async (key: string) => idb.mlp.delete(key)),
}));

import { computeElectrostaticCacheKey, type ElectrostaticGridV1 } from '@/domain/electrostatics';
import { clearMlpGrids, computeMlpField, type MlpField } from '@/domain/mlpField';
import { hydrophobicityStructureFingerprint } from '@/domain/hydrophobicityScales';
import { fieldRepository } from '@/graphics/fields/fieldRepository';
import { resetElectrostaticsStateForTests } from '@/graphics/electrostatics/controller';
import { gridStorageKey } from '@/graphics/electrostatics/sampling';
import { getSurfaceGridCacheStatus, resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import type { SurfaceColoringState } from '@/domain/surfaceColoring';
import { inspectProjectPackage, ProjectPackageError } from '@/persistence/projectPackage';
import { readZipArchive, writeZipArchive } from '@/persistence/zipPackage';
import { StudioSession } from '@/stores/session';

const PDB = (() => {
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
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ALA A${resi.padStart(4)}    ${(dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${oz.toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
})();

function makeEsGrid(): ElectrostaticGridV1 {
  const dims: [number, number, number] = [6, 5, 4];
  const values = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let i = 0; i < values.length; i++) values[i] = Math.fround(Math.sin(i * 0.37) * 3.75);
  const prepParams = { forcefield: 'AMBER', ph: 7, dropWater: true };
  const solverParameters = { method: 'mg-auto', pdie: 2, sdie: 78.54 };
  return {
    formatVersion: 1,
    origin: [-2, -3, -2.5],
    spacing: [1.25, 1.5, 1.1],
    dimensions: dims,
    units: 'kT/e',
    values,
    structureFingerprint: 'unassigned',
    prepParams,
    solver: { name: 'APBS', version: '3.5.0', parameters: solverParameters },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint: 'unassigned',
      prepParams,
      solverVersion: '3.5.0',
      solverParameters,
    }),
    provenance: { generator: 'external-openDx-import', dxSha256: 'cafebabe' },
  };
}

function resetFieldWorld(): void {
  resetElectrostaticsStateForTests();
  resetSurfaceGridStatusForTests();
  clearMlpGrids();
  fieldRepository.resetForTests();
  idb.es.clear();
  idb.mlp.clear();
}

interface PopulatedProject {
  session: StudioSession;
  objectId: string;
  esGrid: ElectrostaticGridV1;
  esKey: string;
  mlpField: MlpField;
  mlpKey: string;
}

async function buildPopulatedSession(): Promise<PopulatedProject> {
  const s = new StudioSession();
  const opened = await s.openPdbText(PDB, 'demo-protein');
  expect(opened.status).toBe('ok');
  const objectId = s.getView().objects[0]!.id;

  const esGrid = makeEsGrid();
  await s.applyElectrostaticsSurfaceTheme({
    grid: esGrid,
    objectIds: [objectId],
    paletteId: 'red-white-blue',
    rangeR: 6.25,
    sourceKind: 'external-dx',
  });
  const esLayer = Object.values(s.getView().surfaceColoring.layers).find((l) => l.kind === 'electrostatics');
  if (!esLayer || esLayer.kind !== 'electrostatics') throw new Error('expected electrostatics layer');
  const esKey = esLayer.fieldKey;
  expect(esKey).toBe(gridStorageKey(esGrid));
  await s.captureScene('ES view');

  const targetObj = (s as unknown as { domain: { objects: Array<{ id: string; atoms: Iterable<any> }> } }).domain
    .objects[0]!;
  const targetAtoms = [...targetObj.atoms].filter((a: any) => a.isPolymer && !a.isSolvent);
  const targetKeys: Record<string, string[]> = { [objectId]: targetAtoms.map((a: any) => a.key) };
  const targetFingerprint = hydrophobicityStructureFingerprint(targetAtoms);
  const mlpField = computeMlpField(targetAtoms, { spacing: 2, gridMargin: 4 });
  s.commitMlpFieldResult(mlpField, {
    jobId: 'mlp-test-job',
    scaleId: 'mlp',
    paletteId: 'blue-red',
    range: [-2.5, 2.5],
    objectIds: [objectId],
    target: 'all',
    targetKeys,
    targetFingerprint,
    surfaceType: 'molecular-surface',
    probeRadius: 1.4,
    opacity: 0.85,
    showLegend: true,
  });
  const mlpLayer = Object.values(s.getView().surfaceColoring.layers).find((l) => l.kind === 'hydrophobicity');
  if (!mlpLayer || mlpLayer.kind !== 'hydrophobicity' || !mlpLayer.fieldKey) {
    throw new Error('expected hydrophobicity MLP layer with fieldKey');
  }
  const mlpKey = mlpLayer.fieldKey;
  await s.captureScene('MLP view');

  return { session: s, objectId, esGrid, esKey, mlpField, mlpKey };
}

function domainOf(s: StudioSession): unknown {
  return (s as unknown as { domain: unknown }).domain;
}

function findLocalDataOffset(bytes: Uint8Array, entryPath: string): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const expected = new TextEncoder().encode(entryPath);
  let pos = 0;
  while (pos + 30 <= bytes.length && view.getUint32(pos, true) === 0x04034b50) {
    const compSize = view.getUint32(pos + 18, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    const matches =
      nameLen === expected.length &&
      expected.every((b, i) => bytes[pos + 30 + i] === b);
    if (matches) return pos + 30 + nameLen + extraLen;
    pos += 30 + nameLen + extraLen + compSize;
  }
  return -1;
}

describe('session project package integration', () => {
  beforeEach(() => {
    resetFieldWorld();
  });

  it('AC1 + AC2: exports deduplicated ES/MLP package and restores bit-identical fields in a clean browser state', async () => {
    const src = await buildPopulatedSession();
    const plannedMissing = await src.session.planProjectPackageExport();
    expect(plannedMissing).toEqual([]);

    const exported = await src.session.exportProjectPackage();
    expect(exported.incomplete).toBe(false);
    expect(exported.filename.endsWith('.molstudio-package.zip')).toBe(true);

    const inspection = await inspectProjectPackage(exported.bytes);
    // Both scenes and the active view reference the two fields; each binary appears once.
    expect(inspection.fields.map((f) => f.fieldKey).sort()).toEqual([src.esKey, src.mlpKey].sort());
    const binPaths = inspection.manifest.entries
      ? Object.keys(inspection.manifest.entries).filter((p) => p.endsWith('.bin'))
      : [];
    expect(binPaths).toHaveLength(2);
    expect(inspection.referencedFieldKeys.sort()).toEqual([src.esKey, src.mlpKey].sort());
    // Structure source file is bundled.
    expect(Object.keys(inspection.manifest.entries).some((p) => p.startsWith('structures/'))).toBe(true);

    // Simulate another browser: empty IndexedDB, empty in-memory repository.
    resetFieldWorld();
    expect(fieldRepository.has(src.esKey)).toBe(false);
    expect(idb.es.size).toBe(0);

    const dst = new StudioSession();
    await dst.openProjectPackageBytes(exported.bytes);

    const dstView = dst.getView();
    const dstMlpLayer = Object.values(dstView.surfaceColoring.layers).find((l) => l.kind === 'hydrophobicity');
    expect(dstMlpLayer).toBeDefined();
    if (dstMlpLayer && dstMlpLayer.kind === 'hydrophobicity') {
      expect(dstMlpLayer.fieldKey).toBe(src.mlpKey);
      expect(dstMlpLayer.paletteId).toBe('blue-red');
      expect(dstMlpLayer.domain).toEqual([-2.5, 2.5]);
      expect(dstMlpLayer.showLegend).toBe(true);
    }
    expect(dstView.scenes.map((sc) => sc.name)).toEqual(['ES view', 'MLP view']);
    const domainScenes = (domainOf(dst) as { scenes: Array<{ name: string; surfaceColoring: SurfaceColoringState }> })
      .scenes;
    const esScene = domainScenes.find((sc) => sc.name === 'ES view')!;
    const esSceneLayer = Object.values(esScene.surfaceColoring.layers).find((l) => l.kind === 'electrostatics');
    expect(esSceneLayer).toBeDefined();
    if (esSceneLayer && esSceneLayer.kind === 'electrostatics') {
      expect(esSceneLayer.fieldKey).toBe(src.esKey);
      expect(esSceneLayer.paletteId).toBe('red-white-blue');
      expect(esSceneLayer.domain).toEqual([-6.25, 6.25]);
    }

    // Bit-identical ES values + identical sampled values.
    const dstSampler = fieldRepository.peekSampler(src.esKey);
    expect(dstSampler).toBeDefined();
    expect(Array.from(dstSampler!.grid.values)).toEqual(Array.from(src.esGrid.values));
    expect(dstSampler!.grid.origin).toEqual(src.esGrid.origin);
    expect(dstSampler!.grid.spacing).toEqual(src.esGrid.spacing);
    const srcSampler = (await import('@/graphics/electrostatics/sampling')).createPreparedGridSampler(src.esGrid);
    for (const [x, y, z] of [
      [0, 0, 0],
      [1.4, 0.7, -1.2],
      [3.2, -0.5, 1.1],
    ]) {
      expect(dstSampler!.sample(x, y, z)).toBe(srcSampler.sample(x, y, z));
    }

    // Bit-identical MLP field.
    const dstMlp = fieldRepository.peekMlpField(src.mlpKey);
    expect(dstMlp).toBeDefined();
    expect(Array.from(dstMlp!.values)).toEqual(Array.from(src.mlpField.values));
    expect(dstMlp!.origin).toEqual(src.mlpField.origin);
    expect(dstMlp!.spacing).toBe(src.mlpField.spacing);
    expect(getSurfaceGridCacheStatus(src.esKey)?.state).not.toBe('missing');
    expect(getSurfaceGridCacheStatus(src.mlpKey)?.state).not.toBe('missing');
  });

  it('AC3: rejects corrupted packages naming the specific resource and leaves domain, view and undo untouched', async () => {
    const src = await buildPopulatedSession();
    const { bytes } = await src.session.exportProjectPackage();

    const dst = new StudioSession();
    await dst.openPdbText(PDB, 'existing-project');
    await dst.captureScene('Baseline scene');
    const beforeDomain = domainOf(dst);
    const beforeObjects = JSON.stringify(dst.getView().objects);
    const beforeScenes = JSON.stringify(dst.getView().scenes);
    const beforeColoring = JSON.stringify(dst.getView().surfaceColoring);
    const beforeCanUndo = dst.getView().canUndo;
    expect(beforeCanUndo).toBe(true);

    const entries = await readZipArchive(bytes);
    const manifestEntry = entries.find((e) => e.path === 'manifest.json')!;
    const manifest = JSON.parse(new TextDecoder().decode(manifestEntry.data)) as {
      fields: Array<{ fieldKey: string; path: string; metaPath: string; dimensions: number[] }>;
    };
    const target = manifest.fields.find((f) => f.fieldKey.startsWith('esg:'))!;
    const encoder = new TextEncoder();

    // 1. Truncation.
    await expect(dst.openProjectPackageBytes(bytes.slice(0, bytes.length - 64))).rejects.toThrow();

    // 2. Bit flip inside the ES .bin payload.
    const flipped = bytes.slice();
    const dataOffset = findLocalDataOffset(flipped, target.path);
    expect(dataOffset).toBeGreaterThan(0);
    flipped[dataOffset + 7]! ^= 0x40;
    await expect(dst.openProjectPackageBytes(flipped)).rejects.toThrow(target.fieldKey);

    // 3. Abnormal dimensions in manifest.json (re-zipped so ZIP CRCs are valid).
    const badDimsManifest = structuredClone(manifest);
    badDimsManifest.fields.find((f) => f.fieldKey === target.fieldKey)!.dimensions = [99, 99, 99];
    const badDimsZip = writeZipArchive(
      entries.map((e) => ({
        path: e.path,
        data: e.path === 'manifest.json' ? encoder.encode(JSON.stringify(badDimsManifest)) : e.data,
      })),
    );
    await expect(dst.openProjectPackageBytes(badDimsZip)).rejects.toThrow(target.fieldKey);

    // 4. Missing .bin entry in archive while manifest still lists it.
    const missingEntryZip = writeZipArchive(entries.filter((e) => e.path !== target.path).map((e) => ({ path: e.path, data: e.data })));
    await expect(dst.openProjectPackageBytes(missingEntryZip)).rejects.toThrow();

    // 5. Bad meta sidecar digest: alter sidecar bytes in archive -> SHA-256 mismatch names resource.
    const tamperedSidecar = entries.map((e) => ({
      path: e.path,
      data: e.path === target.metaPath ? encoder.encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(e.data)), byteOrder: 'big' })) : e.data,
    }));
    await expect(dst.openProjectPackageBytes(writeZipArchive(tamperedSidecar))).rejects.toThrow(target.metaPath);

    expect(domainOf(dst)).toBe(beforeDomain);
    expect(JSON.stringify(dst.getView().objects)).toBe(beforeObjects);
    expect(JSON.stringify(dst.getView().scenes)).toBe(beforeScenes);
    expect(JSON.stringify(dst.getView().surfaceColoring)).toBe(beforeColoring);
    expect(dst.getView().canUndo).toBe(beforeCanUndo);
    // Original fields were not evicted or replaced by failed imports.
    expect(fieldRepository.has(src.esKey)).toBe(true);
  });

  it('AC4: legacy JSON project with absent cached fields loads and flags missing field recovery state', async () => {
    const src = await buildPopulatedSession();
    const legacyJson = src.session.serializeCurrentProjectJson().json;
    expect(JSON.parse(legacyJson).schemaVersion).toBe(1);

    resetFieldWorld();
    const dst = new StudioSession();
    await dst.openProjectText(legacyJson);
    await vi.waitFor(() => {
      expect(getSurfaceGridCacheStatus(src.esKey)?.state).toBe('missing');
      expect(getSurfaceGridCacheStatus(src.mlpKey)?.state).toBe('missing');
    });
    expect(Object.values(dst.getView().surfaceColoring.layers).some((l) => l.kind === 'hydrophobicity' && l.fieldKey === src.mlpKey)).toBe(true);
    expect(dst.getView().scenes).toHaveLength(2);
  });

  it('preflight: reports missing resources, refuses unmarked incomplete export, supports explicit incomplete export and import', async () => {
    const src = await buildPopulatedSession();
    // Drop MLP field from repository + IDB so it cannot be resolved for export.
    fieldRepository.invalidate(src.mlpKey);
    idb.mlp.delete(src.mlpKey);

    const missing = await src.session.planProjectPackageExport();
    expect(missing.map((m) => m.fieldKey)).toEqual([src.mlpKey]);
    expect(missing[0]!.kind).toBe('mlp');
    expect(missing[0]!.usedBy.length).toBeGreaterThan(0);

    let caught: unknown;
    try {
      await src.session.exportProjectPackage({ allowIncomplete: false });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProjectPackageError);
    expect((caught as ProjectPackageError).code).toBe('INCOMPLETE_PACKAGE');
    expect((caught as ProjectPackageError).missingResources?.map((m) => m.fieldKey)).toEqual([src.mlpKey]);

    const incomplete = await src.session.exportProjectPackage({ allowIncomplete: true });
    expect(incomplete.incomplete).toBe(true);
    expect(incomplete.missingResources.map((m) => m.fieldKey)).toEqual([src.mlpKey]);

    resetFieldWorld();
    const dst = new StudioSession();
    await dst.openProjectPackageBytes(incomplete.bytes);
    // ES field restored from package; MLP field explicitly flagged missing for recovery UI.
    expect(fieldRepository.has(src.esKey)).toBe(true);
    expect(getSurfaceGridCacheStatus(src.mlpKey)?.state).toBe('missing');
  });
});
