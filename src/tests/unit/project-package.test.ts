import { describe, expect, it } from 'vitest';
import {
  computeElectrostaticCacheKey,
  type ElectrostaticGridV1,
} from '@/domain/electrostatics';
import { computeMlpField, isMlpFieldConsistentWithKey, mlpGridStorageKey } from '@/domain/mlpField';
import {
  assembleProjectPackage,
  collectFieldUsages,
  collectReferencedFieldKeys,
  inspectProjectPackage,
  ProjectPackageError,
} from '@/persistence/projectPackage';
import { crc32, readZipArchive, writeZipArchive, ZipPackageError } from '@/persistence/zipPackage';
import { gridStorageKey } from '@/graphics/electrostatics/sampling';

const PDB = [
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N  ',
  'ATOM      2  CA  ALA A   1       1.500   0.000   0.000  1.00 20.00           C  ',
  'ATOM      3  C   ALA A   1       2.500   1.200   0.000  1.00 20.00           C  ',
  'END',
  '',
].join('\n');

function makeEsGrid(): ElectrostaticGridV1 {
  const dims: [number, number, number] = [5, 4, 3];
  const values = new Float32Array(dims[0] * dims[1] * dims[2]);
  for (let i = 0; i < values.length; i++) values[i] = (i % 7) * 0.5 - 1.25;
  const prepParams = { forcefield: 'AMBER', ph: 7, dropWater: true };
  const solverParameters = { method: 'mg-auto', pdie: 2, sdie: 78.54 };
  return {
    formatVersion: 1,
    origin: [-12, -14, -16],
    spacing: [0.5, 0.5, 0.5],
    dimensions: dims,
    units: 'kT/e',
    values,
    structureFingerprint: 'sha256:es-fp',
    prepParams,
    solver: { name: 'APBS', version: '3.5.0', parameters: solverParameters },
    createdAt: '2026-01-01T00:00:00.000Z',
    cacheKey: computeElectrostaticCacheKey({
      structureFingerprint: 'sha256:es-fp',
      prepParams,
      solverVersion: '3.5.0',
      solverParameters,
    }),
    provenance: { generator: 'external-openDx-import', dxSha256: 'deadbeef' },
  };
}

const ES_GRID = makeEsGrid();
const ES_KEY = gridStorageKey(ES_GRID);
const MLP_FIELD = computeMlpField(
  [
    { x: 0, y: 0, z: 0, resn: 'ALA', name: 'CA' },
    { x: 2, y: 1, z: 0, resn: 'ILE', name: 'CB' },
  ],
  { spacing: 2, gridMargin: 4 },
);
const MLP_KEY = mlpGridStorageKey(MLP_FIELD);

const ES_COLORING = {
  kind: 'electrostatics',
  fieldKey: ES_KEY,
  objectIds: ['obj1'],
  targetObjectId: 'obj1',
  paletteId: 'red-white-blue',
  domain: [-6.5, 6.5],
  offset: 1.4,
  surfaceType: 'molecular-surface',
  probeRadius: 1.4,
  opacity: 1,
  structureFingerprint: 'unassigned',
  sourceKind: 'external-dx',
  showLegend: true,
};

function makeProjectJson(surfaceColoring: unknown = ES_COLORING, extraScenes: unknown[] = []): string {
  const scene = (id: string, sc: unknown) => ({
    id,
    name: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    camera: null,
    cameraMode: 'perspective',
    clipping: { enabled: false, mode: 'slab', near: 0.1, far: 1000 },
    stickRadius: 0.2,
    lighting: { preset: 'classic', background: '#ffffff' },
    objects: { obj1: { visible: true, masks: {}, colors: {}, labels: {} } },
    surfaceColoring: sc,
  });
  return JSON.stringify({
    format: 'molstudio-project',
    schemaVersion: 1,
    appVersion: '0.1.0',
    savedAt: '2026-01-01T00:00:00.000Z',
    projectName: 'package-test',
    lighting: { preset: 'classic', background: '#ffffff' },
    surfaceColoring,
    fieldReports: { [ES_KEY]: { kind: 'external-dx', note: 'keep me' } },
    profile: { mousePreset: 'modern' },
    objects: [
      { id: 'obj1', name: 'test.pdb', format: 'pdb', sourceText: PDB, revision: 1, visible: true, masks: {}, colors: {}, labels: {} },
    ],
    currentSelection: [],
    selections: [],
    measurements: [],
    results: [],
    overlays: [],
    customColors: {},
    counters: { measurement: 0, result: 0, overlay: 0, selection: 0 },
    activeResultId: null,
    scenes: [scene('scene-a', { ...ES_COLORING, paletteId: 'blue-red' }), scene('scene-b', ES_COLORING), ...extraScenes],
  });
}

function resolvedEs() {
  return { fieldKey: ES_KEY, kind: 'es' as const, grid: ES_GRID };
}
function resolvedMlp() {
  return { fieldKey: MLP_KEY, kind: 'mlp' as const, field: MLP_FIELD };
}

async function rebuildZip(bytes: Uint8Array, mutate: (entries: Map<string, Uint8Array>) => void): Promise<Uint8Array> {
  const zipEntries = await readZipArchive(bytes);
  const map = new Map(zipEntries.map((e) => [e.path, e.data]));
  mutate(map);
  return writeZipArchive([...map.entries()].map(([path, data]) => ({ path, data })));
}

describe('zipPackage native archive codec', () => {
  it('computes standard IEEE CRC-32 and roundtrips stored entries', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    const written = writeZipArchive([
      { path: 'a.txt', data: new TextEncoder().encode('hello') },
      { path: 'bin/空.bin', data: new Uint8Array([1, 2, 3, 255]) },
    ]);
    return readZipArchive(written).then((entries) => {
      expect(entries.map((e) => e.path)).toEqual(['a.txt', 'bin/空.bin']);
      expect(new TextDecoder().decode(entries[0]!.data)).toBe('hello');
      expect([...entries[1]!.data]).toEqual([1, 2, 3, 255]);
    });
  });

  it('detects truncation, missing EOCD and payload bit flips with resource names', async () => {
    const zip = writeZipArchive([{ path: 'fields/sample.bin', data: new Uint8Array(64) }]);
    await expect(readZipArchive(zip.slice(0, zip.length - 5))).rejects.toThrow(/end-of-central-directory|truncated/i);
    await expect(readZipArchive(new Uint8Array(4))).rejects.toThrow(ZipPackageError);

    const flipped = zip.slice();
    const nameLen = new DataView(flipped.buffer).getUint16(26, true);
    flipped[30 + nameLen + 5] ^= 0xff;
    await expect(readZipArchive(flipped)).rejects.toThrow(/fields\/sample\.bin/);

    const cdCorrupt = zip.slice();
    // Central directory offset near EOCD tail: point it past EOF.
    const dv = new DataView(cdCorrupt.buffer);
    const eocd = cdCorrupt.length - 22;
    dv.setUint32(eocd + 16, 0x7ffffff0, true);
    await expect(readZipArchive(cdCorrupt)).rejects.toThrow(/central directory/i);
  });

  it('enforces uncompressed byte budget before decompressing entries', async () => {
    const zip = writeZipArchive([{ path: 'big.bin', data: new Uint8Array(4096) }]);
    await expect(readZipArchive(zip, { maxTotalUncompressedBytes: 1024 })).rejects.toMatchObject({
      code: 'ARCHIVE_TOO_LARGE',
    });
    await expect(readZipArchive(zip, { maxEntries: 0 })).rejects.toMatchObject({ code: 'TOO_MANY_ENTRIES' });
  });
});

describe('projectPackage format, deduplication and verification', () => {
  it('collects fieldKeys from legacy and layers shapes with usage locations', () => {
    const layerSc = {
      kind: 'layers',
      activeLayerId: 'l1',
      layers: {
        l1: { kind: 'electrostatics', fieldKey: ES_KEY },
        l2: { kind: 'hydrophobicity', scaleId: 'mlp', fieldKey: MLP_KEY },
      },
    };
    const projectLike = { surfaceColoring: layerSc, scenes: [{ id: 's1', surfaceColoring: layerSc }] };
    expect(collectReferencedFieldKeys(projectLike).sort()).toEqual([ES_KEY, MLP_KEY].sort());
    const usages = collectFieldUsages(projectLike);
    expect(usages.find((u) => u.fieldKey === ES_KEY)?.usedBy).toHaveLength(2);
  });

  it('deduplicates field data across scenes (AC2) and roundtrips ES + MLP fields bit-exactly', async () => {
    const projectJson = makeProjectJson(ES_COLORING, [
      {
        id: 'scene-mlp',
        name: 'scene-mlp',
        createdAt: '2026-01-01T00:00:00.000Z',
        camera: null,
        cameraMode: 'perspective',
        clipping: { enabled: false, mode: 'slab', near: 0.1, far: 1000 },
        stickRadius: 0.2,
        lighting: { preset: 'classic', background: '#ffffff' },
        objects: { obj1: { visible: true, masks: {}, colors: {}, labels: {} } },
        surfaceColoring: { kind: 'hydrophobicity', scaleId: 'mlp', fieldKey: MLP_KEY, paletteId: 'lipophilicity', domain: [-20, 20], objectIds: ['obj1'], target: 'all', targetKeys: { obj1: ['a'] } },
      },
    ]);
    const built = assembleProjectPackage({
      projectJson,
      resolvedFields: [resolvedEs(), resolvedMlp(), resolvedEs()],
    });
    expect(built.manifest.incomplete).toBe(false);
    expect(built.manifest.fields).toHaveLength(2);
    const zipEntries = await readZipArchive(built.bytes);
    expect(zipEntries.filter((e) => e.path.endsWith('.bin'))).toHaveLength(2);
    expect(zipEntries.find((e) => e.path.startsWith('structures/') && e.path.endsWith('.pdb'))).toBeDefined();

    const inspected = await inspectProjectPackage(built.bytes);
    expect(inspected.referencedFieldKeys.sort()).toEqual([ES_KEY, MLP_KEY].sort());
    const es = inspected.fields.find((f) => f.fieldKey === ES_KEY)!;
    const mlp = inspected.fields.find((f) => f.fieldKey === MLP_KEY)!;
    expect([...es.grid!.values]).toEqual([...ES_GRID.values]);
    expect(es.grid!.provenance).toEqual(ES_GRID.provenance);
    expect(es.grid!.solver).toEqual(ES_GRID.solver);
    expect([...mlp.field!.values]).toEqual([...MLP_FIELD.values]);
    expect(isMlpFieldConsistentWithKey(mlp.field, MLP_KEY)).toBe(true);
  });

  it('rejects truncated packages and preserves specific resource names', async () => {
    const { bytes } = assembleProjectPackage({ projectJson: makeProjectJson(), resolvedFields: [resolvedEs()] });
    await expect(inspectProjectPackage(bytes.slice(0, bytes.length - 17))).rejects.toThrow(/truncated|central-directory|end-of-central-directory/i);
  });

  it('rejects bit-flipped field binary payload naming the field resource', async () => {
    const { bytes } = assembleProjectPackage({ projectJson: makeProjectJson(), resolvedFields: [resolvedEs()] });
    const entries = await readZipArchive(bytes);
    const bin = entries.find((e) => e.path.endsWith('.bin'))!;
    expect(bin.path).toContain(ES_KEY);
    const corrupted = bytes.slice();
    const dv = new DataView(corrupted.buffer);
    const nameLen = dv.getUint16(bin.localHeaderOffset + 26, true);
    const extraLen = dv.getUint16(bin.localHeaderOffset + 28, true);
    corrupted[bin.localHeaderOffset + 30 + nameLen + extraLen + 4] ^= 0x80;
    await expect(inspectProjectPackage(corrupted)).rejects.toThrow(new RegExp(ES_KEY.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  it('rejects wrong SHA-256 digests and inconsistent content keys', async () => {
    const { bytes } = assembleProjectPackage({ projectJson: makeProjectJson(), resolvedFields: [resolvedEs()] });
    const badSha = await rebuildZip(bytes, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      const binPath = manifest.fields[0].path as string;
      manifest.entries[binPath].sha256 = '0'.repeat(64);
      map.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    });
    await expect(inspectProjectPackage(badSha)).rejects.toThrow(/SHA-256|digest|fieldKey/i);

    // Edit ES sidecar origin (and update its manifest digest) while keeping content fieldKey -> key mismatch or geometry mismatch.
    const tamperedGeo = await rebuildZip(bytes, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      const metaPath = manifest.fields[0].metaPath as string;
      const sidecar = JSON.parse(new TextDecoder().decode(map.get(metaPath)!));
      sidecar.esGrid.origin[0] += 5;
      map.set(metaPath, new TextEncoder().encode(JSON.stringify(sidecar)));
      manifest.entries[metaPath].sha256 = '';
      map.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    });
    await expect(inspectProjectPackage(tamperedGeo)).rejects.toThrow(ES_KEY);
  });

  it('rejects abnormal dimensions, missing field files and undeclared missing references (AC3)', async () => {
    const base = assembleProjectPackage({ projectJson: makeProjectJson(), resolvedFields: [resolvedEs()] }).bytes;

    const badDims = await rebuildZip(base, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      manifest.fields[0].dimensions = [99, 99, 99];
      map.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    });
    await expect(inspectProjectPackage(badDims)).rejects.toThrow(ES_KEY);

    const hugeAxis = await rebuildZip(base, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      manifest.fields[0].dimensions = [4096, 1, 1];
      map.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    });
    await expect(inspectProjectPackage(hugeAxis)).rejects.toThrow(ES_KEY);

    const missingBin = await rebuildZip(base, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      map.delete(manifest.fields[0].path as string);
    });
    await expect(inspectProjectPackage(missingBin)).rejects.toThrow(ES_KEY);

    // Field removed from manifest.fields and entries without declaring it in missingResources.
    const undeclaredMissing = await rebuildZip(base, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      const binPath = manifest.fields[0].path as string;
      const metaPath = manifest.fields[0].metaPath as string;
      manifest.fields = [];
      delete manifest.entries[binPath];
      delete manifest.entries[metaPath];
      map.delete(binPath);
      map.delete(metaPath);
      map.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    });
    await expect(inspectProjectPackage(undeclaredMissing)).rejects.toThrow(ES_KEY);
  });

  it('accepts explicitly marked incomplete packages and reports missing field metadata', async () => {
    const { bytes } = assembleProjectPackage({
      projectJson: makeProjectJson(),
      resolvedFields: [],
      missingResources: [{ fieldKey: ES_KEY, kind: 'es', usedBy: ['domain.surfaceColoring'] }],
    });
    const inspected = await inspectProjectPackage(bytes);
    expect(inspected.manifest.incomplete).toBe(true);
    expect(inspected.missingResources.map((m) => m.fieldKey)).toContain(ES_KEY);
    expect(inspected.fields).toHaveLength(0);
  });

  it('enforces JSON entry byte limits and rejects wrong package version', async () => {
    const { bytes } = assembleProjectPackage({ projectJson: makeProjectJson(), resolvedFields: [resolvedEs()] });
    await expect(inspectProjectPackage(bytes, { limits: { maxJsonEntryBytes: 128 } })).rejects.toMatchObject({
      code: 'JSON_TOO_LARGE',
    });

    const badVersion = await rebuildZip(bytes, (map) => {
      const manifest = JSON.parse(new TextDecoder().decode(map.get('manifest.json')!));
      manifest.version = 99;
      map.set('manifest.json', new TextEncoder().encode(JSON.stringify(manifest)));
    });
    await expect(inspectProjectPackage(badVersion)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PACKAGE_VERSION',
    });
  });
});
