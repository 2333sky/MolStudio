import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VdwRadius } from 'molstar/lib/mol-model/structure/model/properties/atomic/measures.js';
import { ElementSymbol } from 'molstar/lib/mol-model/structure/model/types.js';
import { type AtomSelection, addKeys, residueKeyOf } from '@/domain/atoms';
import { buildSpatialGrid, clearSpatialGridCache } from '@/domain/spatialGrid';
import {
  shrakeRupleyAreas,
  shrakeRupleyAreasAsync,
  vdwRadiusOf,
  type SasaAtomLike,
} from '@/tools/colorThemes';
import {
  analyzePocket,
  analyzePocketAsync,
  type PocketAnalysis,
  type PocketAtomLike,
  type PocketObjectLike,
  type PocketOptions,
  type PocketScope,
} from '@/tools/pocket';
import { StudioSession } from '@/stores/session';
import type { DomainState } from '@/domain/state';

const HSG_PDB = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');

// ---------------------------------------------------------------------------
// Independent reference implementations (verbatim pre-stage-3 algorithms)
// ---------------------------------------------------------------------------

function refSasa(atoms: ReadonlyArray<SasaAtomLike>, probeRadius: number): Map<string, number> {
  const areas = new Map<string, number>();
  const n = atoms.length;
  if (n === 0) return areas;
  const radius = new Float64Array(n);
  let maxRadius = 0;
  for (let i = 0; i < n; i++) {
    const clean = (atoms[i]!.elem || '').trim().toUpperCase();
    radius[i] = VdwRadius(ElementSymbol(clean === 'D' ? 'H' : clean)) + probeRadius;
    if (radius[i]! > maxRadius) maxRadius = radius[i]!;
  }
  const grid = buildSpatialGrid(atoms, Math.max(1e-3, 2 * maxRadius));
  const count = 92;
  const inc = Math.PI * (3.0 - Math.sqrt(5.0));
  const offset = 2.0 / count;
  const points: [number, number, number][] = [];
  for (let k = 0; k < count; k++) {
    const y = k * offset - 1.0 + offset / 2.0;
    const r = Math.sqrt(Math.max(0, 1.0 - y * y));
    const phi = k * inc;
    points.push([Math.cos(phi) * r, y, Math.sin(phi) * r]);
  }
  const scalingConstant = (4.0 * Math.PI) / count;
  for (let i = 0; i < n; i++) {
    const a = atoms[i]!;
    const radius1 = radius[i]!;
    const res = grid.find(a.x, a.y, a.z, radius1 + maxRadius);
    const neighbors: { d2: number; sqRadius: number; dx: number; dy: number; dz: number }[] = [];
    for (let k = 0; k < res.count; k++) {
      const j = res.indices[k]!;
      if (j === i) continue;
      const b = atoms[j]!;
      const radius2 = radius[j]!;
      const d2 = res.squaredDistances[k]!;
      const cutoff = radius1 + radius2;
      if (d2 >= cutoff * cutoff) continue;
      neighbors.push({
        d2,
        sqRadius: (d2 + radius1 * radius1 - radius2 * radius2) / (2 * radius1),
        dx: b.x - a.x,
        dy: b.y - a.y,
        dz: b.z - a.z,
      });
    }
    neighbors.sort((p, q) => p.d2 - q.d2);
    let accessible = 0;
    for (const [sx, sy, sz] of points) {
      let occluded = false;
      for (const nb of neighbors) {
        if (sx * nb.dx + sy * nb.dy + sz * nb.dz > nb.sqRadius) {
          occluded = true;
          break;
        }
      }
      if (!occluded) accessible++;
    }
    areas.set(a.key, scalingConstant * accessible * radius1 * radius1);
  }
  return areas;
}

interface LegacyPointAtom {
  objectId: string;
  key: string;
  x: number;
  y: number;
  z: number;
}

function refPocket(
  objects: ReadonlyArray<PocketObjectLike>,
  reference: AtomSelection,
  options: PocketOptions,
): PocketAnalysis {
  const cutoff = options.cutoff;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Pocket cutoff must be a positive number in Å (got '${String(cutoff)}').`);
  }
  if (cutoff > 100) throw new Error(`Pocket cutoff must be at most 100 Å (got ${cutoff}).`);
  const scope: PocketScope = options.scope ?? 'reference-objects';
  const warnings: string[] = [];
  const refAtoms: { obj: PocketObjectLike; atom: PocketAtomLike }[] = [];
  for (const obj of objects) {
    const keys = reference.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) refAtoms.push({ obj, atom });
    }
  }
  if (refAtoms.length === 0) throw new Error('Pocket: reference selection is empty.');
  const refAtomsByObject = new Map<string, { obj: PocketObjectLike; atom: PocketAtomLike }[]>();
  for (const ref of refAtoms) {
    const list = refAtomsByObject.get(ref.obj.id);
    if (list) list.push(ref);
    else refAtomsByObject.set(ref.obj.id, [ref]);
  }
  const toPoint = ({ obj, atom }: { obj: PocketObjectLike; atom: PocketAtomLike }): LegacyPointAtom => ({
    objectId: obj.id,
    key: atom.key,
    x: atom.x,
    y: atom.y,
    z: atom.z,
  });

  const candidateObjects = objects.filter((o) => o.atoms.length > 0);
  const searchedObjects =
    scope === 'all-objects'
      ? candidateObjects
      : candidateObjects.filter((o) => (reference.get(o.id)?.size ?? 0) > 0);

  let allRefPoints: LegacyPointAtom[] = [];
  let allRefGrid: ReturnType<typeof buildSpatialGrid> | null = null;
  let globalHasPolymer = false;
  if (scope === 'all-objects') {
    let refPointAtoms = refAtoms;
    if (options.heavyOnly) {
      const heavy = refAtoms.filter((a) => !a.atom.isHydrogen);
      if (heavy.length === 0) {
        warnings.push('Reference selection contains no heavy atoms; using all reference atoms as reference.');
      } else {
        refPointAtoms = heavy;
      }
    }
    allRefPoints = refPointAtoms.map(toPoint);
    allRefGrid = buildSpatialGrid(allRefPoints, Math.max(cutoff, 1));
    globalHasPolymer = searchedObjects.some((o) => o.atoms.some((a) => a.isPolymer));
  }

  const nearestPointWithin = (atom: { x: number; y: number; z: number }, points: LegacyPointAtom[], grid: NonNullable<typeof allRefGrid>, c: number) => {
    const limitSq = c * c + 1e-9;
    const res = grid.find(atom.x, atom.y, atom.z, Math.sqrt(limitSq));
    let best = Infinity;
    let bestIdx = -1;
    for (let k = 0; k < res.count; k++) {
      const idx = res.indices[k]!;
      const d2 = res.squaredDistances[k]!;
      if (d2 > limitSq) continue;
      if (d2 < best || (d2 === best && (bestIdx < 0 || idx < bestIdx))) {
        best = d2;
        bestIdx = idx;
      }
    }
    return { d2: best, point: bestIdx >= 0 ? points[bestIdx]! : null };
  };

  const matched: { obj: PocketObjectLike; atom: PocketAtomLike; distance: number; refObjectId: string; refKey: string }[] = [];
  for (const obj of searchedObjects) {
    const refKeysForObj = reference.get(obj.id);
    let refPoints: LegacyPointAtom[];
    let refGrid: NonNullable<typeof allRefGrid>;
    let objHasPolymer: boolean;
    if (scope === 'all-objects') {
      refPoints = allRefPoints;
      refGrid = allRefGrid!;
      objHasPolymer = globalHasPolymer;
    } else {
      const objRefAtoms = refAtomsByObject.get(obj.id) ?? [];
      if (objRefAtoms.length === 0) continue;
      let objRefPointAtoms = objRefAtoms;
      if (options.heavyOnly) {
        const heavy = objRefAtoms.filter((a) => !a.atom.isHydrogen);
        if (heavy.length === 0) {
          warnings.push(
            searchedObjects.length === 1
              ? 'Reference selection contains no heavy atoms; using all reference atoms as reference.'
              : `Reference selection in '${obj.name}' contains no heavy atoms; using all reference atoms in '${obj.name}' as reference.`,
          );
        } else {
          objRefPointAtoms = heavy;
        }
      }
      refPoints = objRefPointAtoms.map(toPoint);
      refGrid = buildSpatialGrid(refPoints, Math.max(cutoff, 1));
      objHasPolymer = obj.atoms.some((a) => a.isPolymer);
      if (!objHasPolymer) {
        warnings.push(
          searchedObjects.length === 1
            ? 'No polymer atoms found; using all non-reference atoms as the environment.'
            : `No polymer atoms found in '${obj.name}'; using all non-reference atoms in '${obj.name}' as the environment.`,
        );
      }
    }
    if (refPoints.length === 0) continue;
    for (const atom of obj.atoms) {
      if (refKeysForObj?.has(atom.key)) continue;
      if (objHasPolymer && !atom.isPolymer) continue;
      if (options.heavyOnly && atom.isHydrogen) continue;
      const { d2, point } = nearestPointWithin(atom, refPoints, refGrid, cutoff);
      if (point) {
        matched.push({ obj, atom, distance: Math.sqrt(d2), refObjectId: point.objectId, refKey: point.key });
      }
    }
  }
  if (scope === 'all-objects' && !globalHasPolymer) {
    warnings.push('No polymer atoms found; using all non-reference atoms as the environment.');
  }
  if (scope === 'all-objects' && searchedObjects.length > 1) {
    warnings.push(
      `Environment searched across ${searchedObjects.length} objects in a shared coordinate frame; this assumes the structures are superimposed.`,
    );
  }
  const searchedObjectIds = searchedObjects.map((o) => o.id);
  if (matched.length === 0) {
    warnings.push(`No environment atoms lie within ${cutoff} Å of the reference selection.`);
    return { rows: [], pocket: new Map(), warnings, referenceCount: refAtoms.length, searchedObjectIds };
  }

  interface Group {
    obj: PocketObjectLike;
    chain: string;
    resi: string;
    resn: string;
    residueKey: string;
    minDistance: number;
    nearestKey: string;
    nearestRefObjectId: string;
    nearestRefKey: string;
    memberKeys: Set<string>;
  }
  const groups = new Map<string, Group>();
  const fullResidueCache = new Map<string, string[]>();
  for (const { obj, atom, distance, refObjectId, refKey } of matched) {
    const residueKey = atom.residueKey || residueKeyOf(atom.chain, atom.resi);
    const groupKey = `${obj.id}|${residueKey}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        obj,
        chain: atom.chain,
        resi: atom.resi,
        resn: atom.resn,
        residueKey,
        minDistance: distance,
        nearestKey: atom.key,
        nearestRefObjectId: refObjectId,
        nearestRefKey: refKey,
        memberKeys: new Set(),
      };
      groups.set(groupKey, group);
    }
    if (distance < group.minDistance) {
      group.minDistance = distance;
      group.nearestKey = atom.key;
      group.nearestRefObjectId = refObjectId;
      group.nearestRefKey = refKey;
    }
    if (options.byres) {
      let keys = fullResidueCache.get(groupKey);
      if (!keys) {
        keys = [];
        for (const other of obj.atoms) {
          if ((other.residueKey || residueKeyOf(other.chain, other.resi)) === residueKey) keys.push(other.key);
        }
        fullResidueCache.set(groupKey, keys);
      }
      const refKeys = reference.get(obj.id);
      for (const key of keys) {
        if (refKeys?.has(key)) continue;
        group.memberKeys.add(key);
      }
    } else {
      group.memberKeys.add(atom.key);
    }
  }

  const rows: PocketAnalysis['rows'] = [];
  const pocket: AtomSelection = new Map();
  const sorted = [...groups.values()].sort((a, b) => {
    if (a.minDistance !== b.minDistance) return a.minDistance - b.minDistance;
    if (a.chain !== b.chain) return a.chain.localeCompare(b.chain);
    if (a.resi !== b.resi) return a.resi.localeCompare(b.resi, undefined, { numeric: true });
    return a.obj.id.localeCompare(b.obj.id);
  });
  for (const group of sorted) {
    const members = [...group.memberKeys];
    if (members.length === 0) continue;
    addKeys(pocket, group.obj.id, members);
    rows.push({
      residueId: `${group.resn} ${group.resi}`,
      chain: group.chain,
      resi: group.resi,
      resn: group.resn,
      objectId: group.obj.id,
      objectName: group.obj.name,
      minDistance: group.minDistance,
      members,
      nearestKey: group.nearestKey,
      nearestReference: { objectId: group.nearestRefObjectId, key: group.nearestRefKey },
    });
  }
  return { rows, pocket, warnings, referenceCount: refAtoms.length, searchedObjectIds };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

let atomCounter = 0;
function mkAtom(
  key: string,
  x: number,
  y: number,
  z: number,
  overrides: Partial<PocketAtomLike & SasaAtomLike> = {},
): PocketAtomLike {
  atomCounter++;
  const chain = overrides.chain ?? 'A';
  const resi = overrides.resi ?? '1';
  return {
    key,
    x,
    y,
    z,
    chain,
    resi,
    resn: overrides.resn ?? 'ALA',
    residueKey: overrides.residueKey ?? `${chain}:${resi}`,
    isHydrogen: overrides.isHydrogen ?? false,
    isPolymer: overrides.isPolymer ?? true,
  };
}

function mkObj(id: string, name: string, atoms: PocketAtomLike[]): PocketObjectLike {
  return { id, name, atoms };
}

function sasaOfObj(o: PocketObjectLike): SasaAtomLike[] {
  return o.atoms.map((a, i) => ({
    key: a.key,
    x: a.x,
    y: a.y,
    z: a.z,
    elem: ['C', 'N', 'O', 'S', 'P', 'H', 'D', 'FE', 'CL', ''][i % 10]!,
  }));
}

// ---------------------------------------------------------------------------

describe('Shrák–Rupley SASA optimization equivalence (92 sphere points unchanged)', () => {
  it('matches the legacy implementation bit-for-bit for full and targetKeys subsets', () => {
    clearSpatialGridCache();
    const atoms: SasaAtomLike[] = [];
    const elems = ['C', 'N', 'O', 'S', 'P', 'H', 'D', 'FE', 'CL', 'Xx', ''];
    for (let i = 0; i < 600; i++) {
      // Dense overlapping cluster so occlusion + neighbor ordering are stressed.
      atoms.push({
        key: `a${i}`,
        x: Math.sin(i * 1.7) * 8,
        y: Math.cos(i * 2.3) * 8,
        z: ((i * 37) % 41) * 0.35 - 7,
        elem: elems[i % elems.length]!,
      });
    }
    for (const probe of [0, 1.4]) {
      const expected = refSasa(atoms, probe);
      const actual = shrakeRupleyAreas(atoms, probe);
      expect(actual.size).toBe(atoms.length);
      for (const [k, v] of expected) {
        expect(Object.is(actual.get(k), v)).toBe(true);
      }
      const targetKeys = new Set(atoms.filter((_, i) => i % 7 === 0).map((a) => a.key));
      const subset = shrakeRupleyAreas(atoms, probe, targetKeys);
      expect(subset.size).toBe(targetKeys.size);
      for (const k of targetKeys) {
        expect(Object.is(subset.get(k), expected.get(k))).toBe(true);
      }
    }
  });

  it('memoizes vdwRadiusOf with unchanged values and supports D -> H', () => {
    expect(vdwRadiusOf('D')).toBe(vdwRadiusOf('H'));
    expect(vdwRadiusOf(' cl ')).toBe(vdwRadiusOf('CL'));
    expect(vdwRadiusOf('')).toBe(vdwRadiusOf(' '));
    expect(vdwRadiusOf('C')).toBeGreaterThan(1);
  });

  it('shrakeRupleyAreasAsync is bit-identical to sync and yields cooperatively', async () => {
    const obj = mkObj('o1', 'o1', Array.from({ length: 400 }, (_, i) => mkAtom(`k${i}`, (i % 20) * 0.8, Math.floor(i / 20) * 0.8, 0)));
    const atoms = sasaOfObj(obj);
    const expected = shrakeRupleyAreas(atoms, 1.4);
    let yields = 0;
    const actual = await shrakeRupleyAreasAsync(atoms, 1.4, {
      yieldEvery: 40,
      yieldControl: async () => {
        yields++;
      },
    });
    expect(yields).toBeGreaterThanOrEqual(8);
    expect(actual).toEqual(expected);

    // Cancellation stops chunking early without throwing.
    let cancelYields = 0;
    await shrakeRupleyAreasAsync(atoms, 1.4, {
      yieldEvery: 10,
      isCancelled: () => cancelYields >= 2,
      yieldControl: async () => {
        cancelYields++;
      },
    });
    expect(cancelYields).toBeLessThanOrEqual(3);
  });

  it('matches legacy SASA on real 1hsg atoms', async () => {
    const session = new StudioSession();
    await session.openPdbText(HSG_PDB, 'hsg');
    const domain = (session as unknown as { domain: DomainState }).domain;
    const obj = domain.objects[0]!;
    const expected = refSasa(obj.atoms, 1.4);
    const actual = await shrakeRupleyAreasAsync(obj.atoms, 1.4, { yieldEvery: 100, yieldControl: async () => {} });
    for (const [k, v] of expected) {
      expect(Object.is(actual.get(k), v)).toBe(true);
    }
  }, 30_000);
});

describe('pocket optimization equivalence (scopes, ties, warnings, byres)', () => {
  function buildEdgeCaseScene(): { objects: PocketObjectLike[]; ref: AtomSelection } {
    // objA and objB have overlapping reference coordinates with exact ties.
    const a = mkObj('a', 'alpha', [
      mkAtom('A:1:ALA:H1', 0, 0, 0, { resi: '1', isHydrogen: true }),
      mkAtom('A:1:ALA:CA', 1, 0, 0, { resi: '1', isHydrogen: false }),
      mkAtom('A:2:GLY:N', 4, 0, 0, { resi: '2', resn: 'GLY' }),
      mkAtom('A:2:GLY:CA', 4.5, 0, 0, { resi: '2', resn: 'GLY' }),
      mkAtom('A:2:GLY:H', 4.2, 1, 0, { resi: '2', resn: 'GLY', isHydrogen: true }),
      mkAtom('A:3:GLY:CA', 20, 0, 0, { resi: '3', resn: 'GLY' }),
    ]);
    // Same residue atom order intentionally interleaved; ties at distance 3 from multiple refs.
    const b = mkObj('b', 'beta', [
      mkAtom('B:1:ALA:H2', 0, 0, 0, { chain: 'B', resi: '1', resn: 'ALA', isHydrogen: true, isPolymer: false }),
      mkAtom('B:1:ALA:CB', 3, 0, 0, { chain: 'B', resi: '1', resn: 'ALA', isPolymer: false }),
      // Environment atom with exact same distance to refs in a and b.
      mkAtom('B:9:LIG:C1', 4, 0, 0, { chain: 'B', resi: '9', resn: 'LIG', isPolymer: false }),
      mkAtom('B:9:LIG:H1', 4.5, 0, 0, { chain: 'B', resi: '9', resn: 'LIG', isPolymer: false, isHydrogen: true }),
      // Same key string as a reference key of 'a', but different atom in 'b'.
      mkAtom('A:1:ALA:CA', 1, 0, 0, { chain: 'A', resi: '1', resn: 'ALA', isPolymer: false }),
    ]);
    const c = mkObj('c', 'gamma-h-only-ref', [
      mkAtom('C:1:HID:H', 1, 0.2, 0, { chain: 'C', resi: '1', resn: 'HID', isHydrogen: true }),
      mkAtom('C:1:HID:CD', 3.5, 0, 0, { chain: 'C', resi: '1', resn: 'HID', isHydrogen: false }),
      mkAtom('C:2:HID:NE', 12, 0, 0, { chain: 'C', resi: '2', resn: 'HID' }),
    ]);
    const ref: AtomSelection = new Map([
      ['a', new Set(['A:1:ALA:H1', 'A:1:ALA:CA', 'A:2:GLY:N'])],
      ['b', new Set(['A:1:ALA:CA'])], // same-named key in b too
      ['c', new Set(['C:1:HID:H', 'NO_SUCH_KEY'])], // nonexistent key must not inflate referenceCount
    ]);
    return { objects: [a, b, c], ref };
  }

  it('matches reference algorithm across scope/heavyOnly/byres/cutoff matrix', async () => {
    clearSpatialGridCache();
    const { objects, ref } = buildEdgeCaseScene();
    for (const scope of ['reference-objects', 'all-objects', undefined] as Array<PocketScope | undefined>) {
      for (const heavyOnly of [true, false]) {
        for (const byres of [true, false]) {
          for (const cutoff of [0.5, 3, 4, 6, 50]) {
            const opts: PocketOptions = { cutoff, heavyOnly, byres, ...(scope ? { scope } : {}) };
            const expected = refPocket(objects, ref, opts);
            const actual = analyzePocket(objects, ref, opts);
            expect(actual).toEqual(expected);
            const asyncActual = await analyzePocketAsync(objects, ref, opts, {
              yieldEvery: 3,
              yieldControl: async () => {},
            });
            expect(asyncActual).toEqual(expected);
          }
        }
      }
    }
  });

  it('preserves exact tie-breaking by (distance, object order, atom order) under all-objects', () => {
    const mk = (id: string, order: number) =>
      mkObj(id, id, [
        // Reference atom at origin (key differs per object).
        mkAtom(`${id}:ref`, 0, 0, 0, { chain: 'R', resi: '1', resn: 'LIG' }),
        // Environment atom at (2,0,0) -> distance 2 to ref.
        mkAtom(`${id}:env`, 2, 0, 0, { chain: id, resi: String(order), resn: 'ALA', isPolymer: true }),
      ]);
    const o1 = mk('z-first', 1);
    const o2 = mk('a-second', 2);
    // Environment in o2 also equidistant to both references (both refs at 0,0,0).
    const o3 = mkObj('env-only', 'env-only', [
      mkAtom('E:1:C', 2, 0, 0, { chain: 'E', resi: '1', resn: 'LIG', isPolymer: false }),
    ]);
    const reference = new Map<string, Set<string>>([
      ['z-first', new Set(['z-first:ref'])],
      ['a-second', new Set(['a-second:ref'])],
    ]);
    for (const objects of [[o1, o2, o3], [o2, o1, o3]]) {
      const opts: PocketOptions = { cutoff: 4, heavyOnly: true, byres: false, scope: 'all-objects' };
      expect(analyzePocket(objects, reference, opts)).toEqual(refPocket(objects, reference, opts));
      // Every env atom is equidistant (2 Å) from both refs; first object's ref wins.
      const analysis = analyzePocket(objects, reference, opts);
      expect(analysis.rows.length).toBeGreaterThanOrEqual(2);
      for (const row of analysis.rows) {
        expect(row.nearestReference).toEqual({
          objectId: objects[0]!.id,
          key: `${objects[0]!.id}:ref`,
        });
      }
    }
  });

  it('matches warnings/order and referenceCount when reference contains only nonexistent keys in one object', () => {
    const { objects } = buildEdgeCaseScene();
    const ref = new Map<string, Set<string>>([
      ['a', new Set(['A:1:ALA:CA'])],
      ['b', new Set(['ONLY_NONEXISTENT_KEY'])],
      ['c', new Set(['C:1:HID:H'])], // H-only ref in c triggers heavy fallback warning
    ]);
    for (const scope of ['reference-objects', 'all-objects'] as const) {
      const opts: PocketOptions = { cutoff: 5, heavyOnly: true, byres: true, scope };
      const expected = refPocket(objects, ref, opts);
      expect(analyzePocket(objects, ref, opts)).toEqual(expected);
      expect(expected.referenceCount).toBe(2); // 'A:1:ALA:CA' in a + 'C:1:HID:H' in c
    }
  });

  it('preserves early-return warnings and input validation errors', async () => {
    const a = mkObj('only', 'only', [mkAtom('R1', 0, 0, 0), mkAtom('E1', 100, 0, 0)]);
    const ref = new Map([['only', new Set(['R1'])]]);
    for (const scope of ['reference-objects', 'all-objects'] as const) {
      const opts: PocketOptions = { cutoff: 5, heavyOnly: true, byres: true, scope };
      expect(analyzePocket([a], ref, opts)).toEqual(refPocket([a], ref, opts));
      expect(await analyzePocketAsync([a], ref, opts, { yieldEvery: 1, yieldControl: async () => {} })).toEqual(
        refPocket([a], ref, opts),
      );
    }
    for (const cutoff of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 101]) {
      const opts: PocketOptions = { cutoff, heavyOnly: true, byres: true };
      expect(() => analyzePocket([a], ref, opts)).toThrowError(refErrorMessage(cutoff));
      await expect(analyzePocketAsync([a], ref, opts)).rejects.toThrowError(refErrorMessage(cutoff));
    }
    expect(() => analyzePocket([a], new Map(), { cutoff: 5, heavyOnly: true, byres: true })).toThrow(
      'Pocket: reference selection is empty.',
    );
  });
});

function refErrorMessage(cutoff: number): string {
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    return `Pocket cutoff must be a positive number in Å (got '${String(cutoff)}').`;
  }
  return `Pocket cutoff must be at most 100 Å (got ${cutoff}).`;
}
