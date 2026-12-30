import { type AtomSelection, addKeys, residueKeyOf } from '../domain/atoms';
import { buildSpatialGridFromArrays, type SpatialGrid } from '../domain/spatialGrid';

export interface PocketOptions {
  cutoff: number;
  heavyOnly: boolean;
  byres: boolean;
  /**
   * Which objects the environment is searched in.
   * - `reference-objects` (default): every object that carries reference atoms
   *   is searched against its own reference atoms only, so no distance is ever
   *   measured between two objects.
   * - `all-objects`: any object is searched against every reference atom. This
   *   is the legacy behaviour and only makes sense when the objects share one
   *   coordinate frame (i.e. they were superimposed on purpose).
   */
  scope?: PocketScope;
}

export type PocketScope = 'reference-objects' | 'all-objects';

export interface PocketAtomLike {
  key: string;
  x: number;
  y: number;
  z: number;
  chain: string;
  resi: string;
  resn: string;
  residueKey: string;
  isHydrogen: boolean;
  isPolymer: boolean;
}

export interface PocketObjectLike {
  id: string;
  name: string;
  atoms: ReadonlyArray<PocketAtomLike>;
}

export interface PocketResidueRow {
  residueId: string;
  chain: string;
  resi: string;
  resn: string;
  objectId: string;
  objectName: string;
  minDistance: number;
  members: string[];
  /** Key of the environment atom that produced `minDistance` (nearest to the reference). */
  nearestKey: string;
  /**
   * Reference atom `minDistance` was measured to. Together with `nearestKey`
   * it makes the reported distance auditable as one atom pair. It lives in
   * another object than the environment atom only under `all-objects` scope.
   */
  nearestReference: { objectId: string; key: string };
}

export interface PocketAnalysis {
  rows: PocketResidueRow[];
  pocket: AtomSelection;
  warnings: string[];
  referenceCount: number;
  /** Every object whose atoms were searched, including objects that produced no rows. */
  searchedObjectIds: string[];
}

export interface PocketComputeOptions {
  signal?: AbortSignal;
  isCancelled?: () => boolean;
  /** Atoms processed between cooperative yields (`<= 0` disables yielding). */
  yieldEvery?: number;
  yieldControl?: () => Promise<void>;
}

const DEFAULT_POCKET_YIELD_EVERY = 512;
const defaultPocketYieldControl = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/**
 * Compute the ligand neighbourhood around a reference selection.
 *
 * Environment atoms are polymer atoms (fallback: all non-reference atoms) within
 * `cutoff` Å of the reference heavy atoms, grouped per object + residue and
 * optionally expanded to whole residues. Reference atoms are excluded from the
 * environment, and only inside the object they belong to: atom keys are unique
 * per object, so a same-named atom in another object is a different atom and
 * stays eligible.
 *
 * This is a geometric neighbourhood, not a cavity: it says nothing about
 * pocket volume, druggability or binding strength.
 */
function* analyzePocketSteps(
  objects: ReadonlyArray<PocketObjectLike>,
  reference: ReadonlyMap<string, ReadonlySet<string>>,
  options: PocketOptions,
  yieldEvery: number,
  isCancelled: (() => boolean) | undefined,
): Generator<void, PocketAnalysis, void> {
  const cutoff = options.cutoff;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Pocket cutoff must be a positive number in Å (got '${String(cutoff)}').`);
  }
  if (cutoff > 100) throw new Error(`Pocket cutoff must be at most 100 Å (got ${cutoff}).`);
  const scope: PocketScope = options.scope ?? 'reference-objects';
  const warnings: string[] = [];
  const limitSq = cutoff * cutoff + 1e-9;
  const queryRadius = Math.sqrt(limitSq);

  let sinceYield = 0;
  const cancelledResult = (): PocketAnalysis => ({
    rows: [],
    pocket: new Map(),
    warnings: [],
    referenceCount: 0,
    searchedObjectIds: [],
  });

  // Reference atom indices inside each `objects[i].atoms` (aligned with `objects`).
  const allRefIdxSets: Array<Set<number> | null> = new Array(objects.length).fill(null);
  const heavyRefIdxSets: Array<Set<number> | null> = new Array(objects.length).fill(null);
  let refCount = 0;
  for (let objIdx = 0; objIdx < objects.length; objIdx++) {
    if (isCancelled && isCancelled()) return cancelledResult();
    const obj = objects[objIdx]!;
    const keys = reference.get(obj.id);
    if (!keys || keys.size === 0) continue;
    const allSet = new Set<number>();
    const heavySet = new Set<number>();
    for (let atomIdx = 0; atomIdx < obj.atoms.length; atomIdx++) {
      const atom = obj.atoms[atomIdx]!;
      if (!keys.has(atom.key)) continue;
      allSet.add(atomIdx);
      if (!atom.isHydrogen) heavySet.add(atomIdx);
      if (yieldEvery > 0 && ++sinceYield >= yieldEvery) {
        sinceYield = 0;
        yield;
      }
    }
    allRefIdxSets[objIdx] = allSet;
    heavyRefIdxSets[objIdx] = heavySet;
    refCount += allSet.size;
  }
  if (refCount === 0) throw new Error('Pocket: reference selection is empty.');

  const hasPolymerCache: Array<boolean | undefined> = new Array(objects.length).fill(undefined);
  const hasPolymerOf = (objIdx: number): boolean => {
    const cached = hasPolymerCache[objIdx];
    if (cached !== undefined) return cached;
    const value = objects[objIdx]!.atoms.some((a) => a.isPolymer);
    hasPolymerCache[objIdx] = value;
    return value;
  };

  const candidateIndices: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    if (objects[i]!.atoms.length > 0) candidateIndices.push(i);
  }
  const searchedIndices =
    scope === 'all-objects'
      ? candidateIndices
      : candidateIndices.filter((i) => (reference.get(objects[i]!.id)?.size ?? 0) > 0);

  // Spatial index is built over the eligible reference coordinates ONLY (compact
  // Float64Arrays, no PointAtom wrapper objects). Environment atoms query that tiny
  // grid, and an exact expanded-AABB pre-filter rejects far-away atoms without a
  // grid lookup. Because grid-local index `k` enumerates reference points in
  // (object order, atomIdx) order, tie-breaking on `(d2, k)` is identical to
  // `(d2, objectOrder, atomIdx)` — i.e. identical to the reference implementation.
  interface RefGridIndex {
    grid: SpatialGrid;
    objOrderOfK: Int32Array;
    atomIdxOfK: Int32Array;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    minZ: number;
    maxZ: number;
  }
  const buildRefGridIndex = (
    picks: ReadonlyArray<{ objOrderIdx: number; set: Set<number> }>,
  ): RefGridIndex | null => {
    let total = 0;
    for (const p of picks) total += p.set.size;
    if (total === 0) return null;
    const xs = new Float64Array(total);
    const ys = new Float64Array(total);
    const zs = new Float64Array(total);
    const objOrderOfK = new Int32Array(total);
    const atomIdxOfK = new Int32Array(total);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let k = 0;
    for (const p of picks) {
      const sortedIdx = [...p.set].sort((a, b) => a - b);
      const obj = objects[p.objOrderIdx]!;
      for (const atomIdx of sortedIdx) {
        const a = obj.atoms[atomIdx]!;
        xs[k] = a.x;
        ys[k] = a.y;
        zs[k] = a.z;
        objOrderOfK[k] = p.objOrderIdx;
        atomIdxOfK[k] = atomIdx;
        if (a.x < minX) minX = a.x;
        if (a.x > maxX) maxX = a.x;
        if (a.y < minY) minY = a.y;
        if (a.y > maxY) maxY = a.y;
        if (a.z < minZ) minZ = a.z;
        if (a.z > maxZ) maxZ = a.z;
        k++;
      }
    }
    return {
      grid: buildSpatialGridFromArrays(xs, ys, zs, total, Math.max(cutoff, 1)),
      objOrderOfK,
      atomIdxOfK,
      minX: minX - queryRadius,
      maxX: maxX + queryRadius,
      minY: minY - queryRadius,
      maxY: maxY + queryRadius,
      minZ: minZ - queryRadius,
      maxZ: maxZ + queryRadius,
    };
  };
  const nearestRefLocalK = (
    rg: RefGridIndex,
    x: number,
    y: number,
    z: number,
  ): { k: number; d2: number } => {
    if (x < rg.minX || x > rg.maxX || y < rg.minY || y > rg.maxY || z < rg.minZ || z > rg.maxZ) {
      return { k: -1, d2: Infinity };
    }
    const res = rg.grid.find(x, y, z, queryRadius);
    let bestD2 = Infinity;
    let bestK = -1;
    for (let j = 0; j < res.count; j++) {
      const k = res.indices[j]!;
      const d2 = res.squaredDistances[j]!;
      if (d2 > limitSq) continue;
      if (d2 < bestD2 || (d2 === bestD2 && k < bestK)) {
        bestD2 = d2;
        bestK = k;
      }
    }
    return { k: bestK, d2: bestD2 };
  };

  let globalHasPolymer = false;
  let globalRefGrid: RefGridIndex | null = null;
  if (scope === 'all-objects') {
    let globalHeavyCount = 0;
    for (let i = 0; i < objects.length; i++) {
      globalHeavyCount += heavyRefIdxSets[i]?.size ?? 0;
    }
    const useGlobalHeavy = options.heavyOnly && globalHeavyCount > 0;
    if (options.heavyOnly && globalHeavyCount === 0) {
      warnings.push('Reference selection contains no heavy atoms; using all reference atoms as reference.');
    }
    const picks: Array<{ objOrderIdx: number; set: Set<number> }> = [];
    for (let i = 0; i < objects.length; i++) {
      if (objects[i]!.atoms.length === 0) continue;
      const set = (useGlobalHeavy ? heavyRefIdxSets[i] : allRefIdxSets[i]) ?? undefined;
      if (!set || set.size === 0) continue;
      picks.push({ objOrderIdx: i, set });
    }
    globalRefGrid = buildRefGridIndex(picks);
    globalHasPolymer = searchedIndices.some((i) => hasPolymerOf(i));
  }

  interface MatchedAtom {
    obj: PocketObjectLike;
    atom: PocketAtomLike;
    distance: number;
    refObjectId: string;
    refKey: string;
  }
  const matched: MatchedAtom[] = [];
  for (const objIdx of searchedIndices) {
    if (isCancelled && isCancelled()) return cancelledResult();
    const obj = objects[objIdx]!;
    // Reference atoms are only excluded inside their own object: a same-named
    // atom of another object is a different atom and stays eligible.
    const refKeysForObj = reference.get(obj.id);
    if (scope === 'all-objects') {
      const rg = globalRefGrid!;
      if (!rg) continue;
      for (let atomIdx = 0; atomIdx < obj.atoms.length; atomIdx++) {
        const atom = obj.atoms[atomIdx]!;
        if (isCancelled && isCancelled()) return cancelledResult();
        if (refKeysForObj?.has(atom.key)) continue;
        if (globalHasPolymer && !atom.isPolymer) continue;
        if (options.heavyOnly && atom.isHydrogen) continue;
        if (yieldEvery > 0 && ++sinceYield >= yieldEvery) {
          sinceYield = 0;
          yield;
        }
        const near = nearestRefLocalK(rg, atom.x, atom.y, atom.z);
        if (near.k >= 0) {
          const k = near.k;
          const refObj = objects[rg.objOrderOfK[k]!]!;
          matched.push({
            obj,
            atom,
            distance: Math.sqrt(near.d2),
            refObjectId: refObj.id,
            refKey: refObj.atoms[rg.atomIdxOfK[k]!]!.key,
          });
        }
      }
    } else {
      const allSet = allRefIdxSets[objIdx];
      if (!allSet || allSet.size === 0) continue;
      let eligibleRefSet = allSet;
      if (options.heavyOnly) {
        const heavySet = heavyRefIdxSets[objIdx];
        if (!heavySet || heavySet.size === 0) {
          warnings.push(
            searchedIndices.length === 1
              ? 'Reference selection contains no heavy atoms; using all reference atoms as reference.'
              : `Reference selection in '${obj.name}' contains no heavy atoms; using all reference atoms in '${obj.name}' as reference.`,
          );
        } else {
          eligibleRefSet = heavySet;
        }
      }
      const objHasPolymer = hasPolymerOf(objIdx);
      if (!objHasPolymer) {
        warnings.push(
          searchedIndices.length === 1
            ? 'No polymer atoms found; using all non-reference atoms as the environment.'
            : `No polymer atoms found in '${obj.name}'; using all non-reference atoms in '${obj.name}' as the environment.`,
        );
      }
      if (eligibleRefSet.size === 0) continue;
      const rg = buildRefGridIndex([{ objOrderIdx: objIdx, set: eligibleRefSet }])!;
      for (let atomIdx = 0; atomIdx < obj.atoms.length; atomIdx++) {
        const atom = obj.atoms[atomIdx]!;
        if (isCancelled && isCancelled()) return cancelledResult();
        if (refKeysForObj?.has(atom.key)) continue;
        if (objHasPolymer && !atom.isPolymer) continue;
        if (options.heavyOnly && atom.isHydrogen) continue;
        if (yieldEvery > 0 && ++sinceYield >= yieldEvery) {
          sinceYield = 0;
          yield;
        }
        const near = nearestRefLocalK(rg, atom.x, atom.y, atom.z);
        if (near.k >= 0) {
          matched.push({
            obj,
            atom,
            distance: Math.sqrt(near.d2),
            refObjectId: obj.id,
            refKey: obj.atoms[rg.atomIdxOfK[near.k]!]!.key,
          });
        }
      }
    }
  }
  if (scope === 'all-objects' && !globalHasPolymer) {
    warnings.push('No polymer atoms found; using all non-reference atoms as the environment.');
  }
  if (scope === 'all-objects' && searchedIndices.length > 1) {
    warnings.push(
      `Environment searched across ${searchedIndices.length} objects in a shared coordinate frame; this assumes the structures are superimposed.`,
    );
  }
  const searchedObjectIds = searchedIndices.map((i) => objects[i]!.id);
  if (matched.length === 0) {
    warnings.push(`No environment atoms lie within ${cutoff} Å of the reference selection.`);
    return { rows: [], pocket: new Map(), warnings, referenceCount: refCount, searchedObjectIds };
  }

  // Group matched atoms by residue, optionally expanding to whole residues.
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
  const residueKeysByObj = new Map<PocketObjectLike, Map<string, string[]>>();
  for (const { obj, atom, distance, refObjectId, refKey } of matched) {
    if (isCancelled && isCancelled()) return cancelledResult();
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
        let byResidue = residueKeysByObj.get(obj);
        if (!byResidue) {
          byResidue = new Map();
          for (const other of obj.atoms) {
            const rk = other.residueKey || residueKeyOf(other.chain, other.resi);
            const list = byResidue.get(rk);
            if (list) list.push(other.key);
            else byResidue.set(rk, [other.key]);
          }
          residueKeysByObj.set(obj, byResidue);
        }
        keys = byResidue.get(residueKey) ?? [];
        fullResidueCache.set(groupKey, keys);
      }
      // Whole-residue expansion never adds the reference atoms back.
      const refKeys = reference.get(obj.id);
      for (const key of keys) {
        if (refKeys?.has(key)) continue;
        group.memberKeys.add(key);
      }
    } else {
      group.memberKeys.add(atom.key);
    }
    if (yieldEvery > 0 && ++sinceYield >= yieldEvery) {
      sinceYield = 0;
      yield;
    }
  }

  const rows: PocketResidueRow[] = [];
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
  return { rows, pocket, warnings, referenceCount: refCount, searchedObjectIds };
}

export function analyzePocket(
  objects: ReadonlyArray<PocketObjectLike>,
  reference: ReadonlyMap<string, ReadonlySet<string>>,
  options: PocketOptions,
): PocketAnalysis {
  const gen = analyzePocketSteps(objects, reference, options, 0, undefined);
  while (true) {
    const step = gen.next();
    if (step.done) return step.value;
  }
}

/**
 * Cooperative-chunked `analyzePocket` for Worker execution. Returns identical
 * results (rows, pocket members, warnings and their order) to `analyzePocket`;
 * callers check `signal`/`isCancelled` to discard partial work on cancel.
 */
export async function analyzePocketAsync(
  objects: ReadonlyArray<PocketObjectLike>,
  reference: ReadonlyMap<string, ReadonlySet<string>>,
  options: PocketOptions,
  runOptions: PocketComputeOptions = {},
): Promise<PocketAnalysis> {
  const isCancelled = () => !!runOptions.signal?.aborted || !!runOptions.isCancelled?.();
  const yieldEvery = runOptions.yieldEvery ?? DEFAULT_POCKET_YIELD_EVERY;
  const yieldControl = runOptions.yieldControl ?? defaultPocketYieldControl;
  const gen = analyzePocketSteps(objects, reference, options, yieldEvery, isCancelled);
  let step = gen.next();
  while (!step.done) {
    await yieldControl();
    step = gen.next();
  }
  return step.value;
}
