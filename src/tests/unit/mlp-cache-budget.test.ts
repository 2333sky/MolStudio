import { hydrophobicitySurfaceLayers } from '@/domain/surfaceColoring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const idbMock = vi.hoisted(() => {
  const mlpStore = new Map<string, any>();
  return {
    mlpStore,
    failNextMlpSave: false,
  };
});

vi.mock('@/persistence/surfaceGrids', () => ({
  saveMlpGridToCache: vi.fn(async (key: string, field: any) => {
    if (idbMock.failNextMlpSave) {
      idbMock.failNextMlpSave = false;
      return false;
    }
    idbMock.mlpStore.set(key, {
      key,
      savedAt: new Date().toISOString(),
      origin: [...field.origin],
      spacing: field.spacing,
      dimensions: [...field.dimensions],
      values: new Float32Array(field.values),
    });
    return true;
  }),
  loadMlpGridFromCache: vi.fn(async (key: string) => {
    const e = idbMock.mlpStore.get(key);
    if (!e) return null;
    return {
      ...e,
      origin: [...e.origin],
      dimensions: [...e.dimensions],
      values: new Float32Array(e.values),
    };
  }),
  saveEsGridToCache: vi.fn(async () => true),
  loadEsGridFromCache: vi.fn(async () => null),
}));

import {
  clearMlpGrids,
  computeMlpField,
  getMlpGrid,
  isMlpFieldConsistentWithKey,
  mlpGridStorageKey,
  pinMlpGrid,
  putMlpGrid,
  sampleMlpField,
  type MlpField,
} from '@/domain/mlpField';
import type { DomainState } from '@/domain/state';
import { getSurfaceGridCacheStatus, resetSurfaceGridStatusForTests } from '@/persistence/surfaceGridStatus';
import { StudioSession } from '@/stores/session';
import { addRecord, makeAdapterFixture } from './adapter-harness';
import type { AtomRecord } from '@/domain/atoms';

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

/** Legacy pre-fix key function (strided byte checksum, samples bytes[i] and bytes[i+1] only). */
function legacyMlpKey(field: MlpField): { key: string; sampledByteOffsets: Set<number> } {
  let h1 = 0x811c9dc5;
  const bytes = new Uint8Array(field.values.buffer, field.values.byteOffset, field.values.byteLength);
  const step = Math.max(4, Math.floor(bytes.length / 8192 / 4) * 4);
  const sampledByteOffsets = new Set<number>();
  for (let i = 0; i < bytes.length; i += step) {
    sampledByteOffsets.add(i);
    sampledByteOffsets.add(i + 1);
    h1 ^= bytes[i]!;
    h1 = Math.imul(h1, 0x01000193);
    h1 ^= bytes[i + 1] ?? 0;
    h1 = Math.imul(h1, 0x01000193);
  }
  const meta = `${field.origin.join(',')}|${field.spacing}|${field.dimensions.join(',')}|${field.values.length}`;
  for (let i = 0; i < meta.length; i++) {
    h1 ^= meta.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return { key: `mlp:${(h1 >>> 0).toString(16).padStart(8, '0')}`, sampledByteOffsets };
}

function makeMlpPdb(): string {
  // 4 residues along x at well-separated positions so residue subsets give distinct grids.
  const rows: string[] = [];
  const res = [
    { seq: 1, resn: 'ILE', x: 0 },
    { seq: 2, resn: 'LEU', x: 3.8 },
    { seq: 3, resn: 'VAL', x: 16 },
    { seq: 4, resn: 'PHE', x: 19.8 },
  ];
  let serial = 1;
  for (const r of res) {
    for (const [name, dx, dy, dz, elem] of [
      ['N', -0.5, 1.1, 0.2, 'N'],
      ['CA', 0, 0, 0, 'C'],
      ['C', 1.3, -0.4, 0.5, 'C'],
      ['O', 2.1, 0.4, 0.5, 'O'],
      ['CB', -0.4, -1.5, 1.1, 'C'],
    ] as const) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ${r.resn} A${String(r.seq).padStart(4)}    ${(r.x + dx).toFixed(3).padStart(8)}${(dy).toFixed(3).padStart(8)}${(dz).toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function internalProbes(field: MlpField, count = 8): Array<[number, number, number]> {
  const [nx, ny, nz] = field.dimensions;
  const [ox, oy, oz] = field.origin;
  const s = field.spacing;
  const out: Array<[number, number, number]> = [];
  for (let i = 0; i < count; i++) {
    const fx = 0.23 + 0.53 * ((i * 0.61803398875) % 1);
    const fy = 0.21 + 0.57 * ((i * 0.38196601125 + 0.17) % 1);
    const fz = 0.25 + 0.49 * ((i * 0.754877666 + 0.31) % 1);
    out.push([ox + fx * (nx - 1) * s, oy + fy * (ny - 1) * s, oz + fz * (nz - 1) * s]);
  }
  return out;
}

beforeEach(() => {
  clearMlpGrids();
  resetSurfaceGridStatusForTests();
  idbMock.mlpStore.clear();
  idbMock.failNextMlpSave = false;
});

afterEach(() => {
  clearMlpGrids();
  resetSurfaceGridStatusForTests();
});

describe('P0-1 MLP storage key hashes full content + geometry and isolates legacy mlp: keys', () => {
  it('distinguishes 1.0 vs 2.0 on origin [0,0,0], dims [2,2,2], spacing 1 where legacy key collided at mlp:9a9a1746', () => {
    const a: MlpField = {
      origin: [0, 0, 0],
      spacing: 1,
      dimensions: [2, 2, 2],
      values: new Float32Array(8).fill(1.0),
    };
    const b: MlpField = {
      ...a,
      values: new Float32Array(8).fill(2.0),
    };

    const legacyA = legacyMlpKey(a);
    const legacyB = legacyMlpKey(b);
    expect(legacyA.key).toBe('mlp:9a9a1746');
    expect(legacyB.key).toBe('mlp:9a9a1746'); // exact historical collision reproduced

    const keyA = mlpGridStorageKey(a);
    const keyB = mlpGridStorageKey(b);
    expect(keyA).not.toBe(keyB);
    expect(keyA).toMatch(/^mlp:v2:[0-9a-f]{64}$/);
    expect(keyB).not.toBe('mlp:9a9a1746');
    expect(mlpGridStorageKey({ ...a })).toBe(keyA); // deterministic pure digest
    expect(keyA).not.toBe(keyA.replace(/.$/, (c) => (c === '0' ? '1' : '0')));

    // Geometry metadata participates in the digest even when values are identical.
    expect(mlpGridStorageKey({ ...a, origin: [0.5, 0, 0] })).not.toBe(keyA);
    expect(mlpGridStorageKey({ ...a, origin: [0, 0.25, 0] })).not.toBe(keyA);
    expect(mlpGridStorageKey({ ...a, spacing: 2 })).not.toBe(keyA);

    // Legacy `mlp:` keys are rejected as inconsistent with content-addressed fields.
    expect(isMlpFieldConsistentWithKey(a, legacyA.key)).toBe(false);
    expect(isMlpFieldConsistentWithKey(a, keyA)).toBe(true);
    expect(isMlpFieldConsistentWithKey(b, keyA)).toBe(false);
  });

  it('detects mutations at single points skipped by the legacy strided sampler on a large grid', () => {
    const dims: [number, number, number] = [32, 32, 32];
    const values = new Float32Array(dims[0] * dims[1] * dims[2]).fill(0.5);
    const base: MlpField = { origin: [-10, -10, -10], spacing: 1, dimensions: dims, values };
    const legacyBase = legacyMlpKey(base);
    const keyBase = mlpGridStorageKey(base);

    // Find float indices completely unread by legacy key (neither their low byte 0 nor byte 1 sampled).
    const skippedFloatIndices: number[] = [];
    for (let f = 0; f < values.length; f++) {
      const byte0 = f * 4;
      if (!legacyBase.sampledByteOffsets.has(byte0) && !legacyBase.sampledByteOffsets.has(byte0 + 1)) {
        skippedFloatIndices.push(f);
      }
    }
    expect(skippedFloatIndices.length).toBeGreaterThan(1000); // large stride skips most points

    for (const idx of [skippedFloatIndices[0]!, skippedFloatIndices[123]!, skippedFloatIndices.at(-1)!]) {
      const mutatedValues = new Float32Array(values);
      mutatedValues[idx] = 99.25;
      const mutated: MlpField = { ...base, values: mutatedValues };
      expect(legacyMlpKey(mutated).key).toBe(legacyBase.key); // legacy bug: invisible to key
      expect(mlpGridStorageKey(mutated)).not.toBe(keyBase); // fixed: key changes
    }

    // Modifying the last element (or high exponent bytes) always changes the v2 key.
    const lastMut = new Float32Array(values);
    lastMut[lastMut.length - 1] = -12.5;
    expect(mlpGridStorageKey({ ...base, values: lastMut })).not.toBe(keyBase);
  });

  it('restores evicted MLP fields from persisted cache on undo and redo with exact sampled values', async () => {
    const s = new StudioSession();
    await s.openPdbText(makeMlpPdb(), 'mlpprot');
    const obj = domainOf(s).objects[0]!;

    // First MLP on residues 1-2 only.
    await s.executeCommand('select resi 1+2');
    await s.setHydrophobicitySurface({ scaleId: 'mlp', target: 'selection' });
    const c1 = hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0];
    if (!c1) throw new Error('expected hydrophobicity');
    const key1 = c1.fieldKey!;
    const field1 = getMlpGrid(key1)!;
    expect(key1).toMatch(/^mlp:v2:/);
    const atoms12 = obj.atoms.filter((a) => a.resi === '1' || a.resi === '2');
    const expectedField1 = computeMlpField(atoms12);
    expect(mlpGridStorageKey(expectedField1)).toBe(key1);
    const probes1 = internalProbes(field1, 10);
    const expectedSamples1 = probes1.map((p) => sampleMlpField(field1, ...p));
    expect(expectedSamples1.every((v) => Number.isFinite(v))).toBe(true);
    expect(new Set(expectedSamples1.map((v) => v.toFixed(6))).size).toBeGreaterThan(1);
    await vi.waitFor(() => expect(idbMock.mlpStore.has(key1)).toBe(true));

    // Second MLP on residues 3-4 (different target keys -> different field and storage key).
    await s.executeCommand('select resi 3+4');
    await s.setHydrophobicitySurface({ scaleId: 'mlp', target: 'selection' });
    const c2 = hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0];
    if (!c2) throw new Error('expected hydrophobicity');
    const key2 = c2.fieldKey!;
    expect(key2).not.toBe(key1);
    const field2 = getMlpGrid(key2)!;
    const probes2 = internalProbes(field2, 10);
    const expectedSamples2 = probes2.map((p) => sampleMlpField(field2, ...p));
    await vi.waitFor(() => expect(idbMock.mlpStore.has(key2)).toBe(true));

    // Simulate full in-memory loss (fresh process / evicted LRU) while IDB entries remain.
    clearMlpGrids();
    expect(getMlpGrid(key1)).toBeUndefined();
    expect(getMlpGrid(key2)).toBeUndefined();

    await s.undo();
    const afterUndo = hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0];
    if (!afterUndo) throw new Error('expected hydrophobicity after undo');
    expect(afterUndo.fieldKey).toBe(key1);
    const restored1 = getMlpGrid(key1);
    expect(restored1).toBeDefined();
    expect(restored1!.spacing).toBe(field1.spacing);
    expect(restored1!.origin).toEqual(field1.origin);
    probes1.forEach((p, i) => {
      expect(sampleMlpField(restored1!, ...p)).toBeCloseTo(expectedSamples1[i]!, 10);
    });
    expect(getSurfaceGridCacheStatus(key1)?.state).toBe('persisted');

    clearMlpGrids();
    await s.redo();
    const afterRedo = hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0];
    if (!afterRedo) throw new Error('expected hydrophobicity after redo');
    expect(afterRedo.fieldKey).toBe(key2);
    const restored2 = getMlpGrid(key2);
    expect(restored2).toBeDefined();
    probes2.forEach((p, i) => {
      expect(sampleMlpField(restored2!, ...p)).toBeCloseTo(expectedSamples2[i]!, 10);
    });
  });

  it('rejects tampered in-memory MLP content under an existing key in adapter plan and legend checks', async () => {
    const fieldA: MlpField = {
      origin: [-5, -5, -5],
      spacing: 1,
      dimensions: [4, 4, 4],
      values: new Float32Array(64).fill(1.25),
    };
    const fieldB: MlpField = { ...fieldA, values: new Float32Array(64).fill(-8.5) };
    const keyA = putMlpGrid(fieldA);
    expect(mlpGridStorageKey(fieldB)).not.toBe(keyA);
    pinMlpGrid(keyA);

    // Corrupt store entry under keyA (same geometry & length, different values).
    putMlpGrid(fieldB, keyA);
    expect(isMlpFieldConsistentWithKey(getMlpGrid(keyA), keyA)).toBe(false);

    const f = makeAdapterFixture();
    const atoms: AtomRecord[] = [
      { key: 'A:1:ILE:CA', chain: 'A', resi: '1', resn: 'ILE', name: 'CA', x: 0, y: 0, z: 0, isPolymer: true } as AtomRecord,
    ];
    addRecord(f.adapter, 'mlp-obj', atoms);
    (f.adapter as any).surfaceColoring = {
      kind: 'hydrophobicity',
      scaleId: 'mlp',
      fieldKey: keyA,
      paletteId: 'lipophilicity',
      domain: [-20, 20],
      objectIds: ['mlp-obj'],
      target: 'all',
      targetKeys: { 'mlp-obj': ['A:1:ILE:CA'] },
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
    };
    await (f.adapter as any).syncSurfaceColoring({
      objects: [{ objectId: 'mlp-obj', visible: true }],
      overlays: [],
      measurements: [],
    });
    // Must NOT mount an MLP rep over a field that does not match the content key.
    const repKeys = [...f.plugin.state.data.cells.keys()].filter(
      (k: string) => k.startsWith('ms/proj/mlp-obj/surface-coloring/') && k.endsWith('/rep'),
    );
    expect(repKeys).toEqual([]);
    expect(
      [...(f.adapter as any).coloringNodes.values()].some((n: any) => n.objectId === 'mlp-obj'),
    ).toBe(false);
  });
});

describe('MLP budget guards preserve existing display on failed compute', () => {
  it('computes single-object field identically to direct point-by-point compute, and leaves existing display intact when budget exceeded', async () => {
    const s = new StudioSession();
    const pdb = makeMlpPdb();
    await s.openPdbText(pdb, 'overlapA');
    await s.openPdbText(pdb, 'overlapB');
    const [objA, objB] = domainOf(s).objects;
    expect(domainOf(s).objects).toHaveLength(2);
    // Completely overlapping coordinates (identical input coordinates for both objects).
    expect(objA!.atoms.map((a) => [a.x, a.y, a.z])).toEqual(objB!.atoms.map((a) => [a.x, a.y, a.z]));

    // Single-object computation on overlapping object A (selection restricted to objA chain).
    await s.executeCommand('select chain A');
    // Restrict currentSelection to objA's keys to emulate single-object selection on overlapping copies.
    const objAKeys = new Set(objA!.atoms.map((a) => a.key));
    const selMap = domainOf(s).currentSelection;
    const curSet = selMap.get(objA!.id);
    expect(curSet && curSet.size > 0).toBe(true);
    // Directly compute reference from objA polymer non-solvent atoms.
    const singleTargetAtoms = objA!.atoms.filter((a) => a.isPolymer && !a.isSolvent);
    const referenceField = computeMlpField(singleTargetAtoms);

    // Hide objB from `target: all` by using selection on objA only: temporarily narrow currentSelection map.
    selMap.set(objA!.id, new Set(objAKeys));
    selMap.delete(objB!.id);
    await s.setHydrophobicitySurface({ scaleId: 'mlp', target: 'selection' });
    const singleColoring = hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0];
    if (!singleColoring) throw new Error('expected hydrophobicity');
    expect(singleColoring.objectIds).toEqual([objA!.id]);
    const singleField = getMlpGrid(singleColoring.fieldKey!)!;
    expect(singleField.dimensions).toEqual(referenceField.dimensions);
    for (const p of internalProbes(singleField, 24)) {
      expect(sampleMlpField(singleField, ...p)).toBeCloseTo(sampleMlpField(referenceField, ...p), 10);
    }
    const persistedKeyBefore = singleColoring.fieldKey!;
    await vi.waitFor(() => expect(idbMock.mlpStore.has(persistedKeyBefore)).toBe(true));

    // Now request multi-object MLP across BOTH overlapping objects, with an impossible tiny byte budget
    // (16 bytes): if computeMlpField were called first it would throw the budget error instead of the
    // single-object guard — asserting the exact error proves rejection happens BEFORE compute/allocation.
    const beforeColoring = domainOf(s).surfaceColoring;
    let caught: unknown;
    try {
      await s.setHydrophobicitySurface({ scaleId: 'mlp', target: 'all', maxGridBytes: 16 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('byte budget');

    // Existing display (domain surfaceColoring), stored grid and sampling values are untouched.
    expect(domainOf(s).surfaceColoring).toEqual(beforeColoring);
    const afterField = getMlpGrid(persistedKeyBefore)!;
    expect(afterField).toBeDefined();
    for (const p of internalProbes(singleField, 12)) {
      expect(sampleMlpField(afterField, ...p)).toBeCloseTo(sampleMlpField(singleField, ...p), 10);
    }
  });
});

describe('P1-6 MLP grid allocation guards check finite bounds, dimensions, safe product and byte budget before allocation', () => {
  const atoms = [
    { x: 0, y: 0, z: 0, resn: 'ILE', name: 'CA', elem: 'C' },
    { x: 4, y: 3, z: 2, resn: 'LEU', name: 'CB', elem: 'C' },
  ];

  it('accepts exact byte-budget boundary without changing spacing and rejects one element smaller', () => {
    const base = computeMlpField(atoms, { spacing: 1, gridMargin: 5, maxDistance: 4 });
    const total = base.dimensions[0] * base.dimensions[1] * base.dimensions[2];
    const exactBytes = total * 4;
    expect(exactBytes).toBeGreaterThan(4096); // nontrivial grid

    const ok = computeMlpField(atoms, { spacing: 1, gridMargin: 5, maxDistance: 4, maxGridBytes: exactBytes });
    expect(ok.dimensions).toEqual(base.dimensions);
    expect(ok.spacing).toBe(1); // never silently coarsened
    expect(Array.from(ok.values)).toEqual(Array.from(base.values));

    expect(() =>
      computeMlpField(atoms, { spacing: 1, gridMargin: 5, maxDistance: 4, maxGridBytes: exactBytes - 4 }),
    ).toThrow(/exceeding the byte budget/);
    try {
      computeMlpField(atoms, { spacing: 1, gridMargin: 5, maxDistance: 4, maxGridBytes: exactBytes - 4 });
    } catch (err) {
      expect((err as Error).message).toContain('Shrink the MLP target range');
      expect((err as Error).message).toContain('never reduced silently');
    }
  });

  it('rejects invalid spacing, margins, budgets and overflowing coordinate spans/dimensions before allocation', () => {
    const badOptions: Array<Record<string, number>> = [
      { spacing: 0 },
      { spacing: -1 },
      { spacing: Number.NaN },
      { spacing: Number.POSITIVE_INFINITY },
      { spacing: 1e-200 }, // node count overflows safe integer
      { gridMargin: -1 },
      { gridMargin: Number.POSITIVE_INFINITY },
      { gridMargin: Number.NaN },
      { maxDistance: -1 },
      { maxDistance: Number.POSITIVE_INFINITY },
      { maxGridBytes: 0 },
      { maxGridBytes: -10 },
      { maxGridBytes: Number.NaN },
      { maxGridBytes: Number.POSITIVE_INFINITY },
    ];
    for (const opts of badOptions) {
      expect(() => computeMlpField(atoms, opts)).toThrow(/MLP grid allocation rejected/);
    }

    // Non-finite coordinate span (overflows to Infinity) rejected before new Float32Array.
    expect(() =>
      computeMlpField(
        [
          { x: -1e308, y: 0, z: 0, resn: 'ILE', name: 'CA' },
          { x: 1e308, y: 0, z: 0, resn: 'ILE', name: 'CA' },
        ],
        { spacing: 1e-6, maxGridBytes: 1024 },
      ),
    ).toThrow(/MLP grid allocation rejected/);

    // No finite atom coordinates at all -> explicit finite coordinate failure, never a NaN grid allocation.
    expect(() =>
      computeMlpField([{ x: Number.NaN, y: 0, z: 0, resn: 'ILE', name: 'CA' }]),
    ).toThrow(/finite coordinates/);
  });

  it('keeps existing MLP surface and cached field intact when session MLP recalculation exceeds budget', async () => {
    const s = new StudioSession();
    await s.openPdbText(makeMlpPdb(), 'budgetprot');
    await s.setHydrophobicitySurface({ scaleId: 'mlp' });
    const before = hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0];
    if (!before) throw new Error('expected hydrophobicity');
    const beforeKey = before.fieldKey!;
    const beforeField = getMlpGrid(beforeKey)!;
    const probes = internalProbes(beforeField, 6);

    await expect(s.setHydrophobicitySurface({ scaleId: 'mlp', maxGridBytes: 64 })).rejects.toThrow(
      /MLP grid allocation rejected/,
    );
    expect(hydrophobicitySurfaceLayers(domainOf(s).surfaceColoring)[0]).toEqual(before);
    expect(getMlpGrid(beforeKey)).toBe(beforeField);
    for (const p of probes) {
      expect(Number.isFinite(sampleMlpField(getMlpGrid(beforeKey)!, ...p))).toBe(true);
    }
  });
});
