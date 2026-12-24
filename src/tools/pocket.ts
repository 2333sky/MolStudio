import { AtomSelection, addKeys, residueKeyOf } from '../domain/atoms';
import { buildSpatialGrid, type SpatialGrid } from '../domain/spatialGrid';
import type { DomainObject } from '../domain/state';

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

interface PointAtom {
  objectId: string;
  key: string;
  x: number;
  y: number;
  z: number;
}

/**
 * Nearest reference point within `cutoff` Å using Mol*'s `GridLookup3D`,
 * preserving deterministic first-in-array tie-breaking.
 */
function nearestPointWithin(
  atom: { x: number; y: number; z: number },
  points: PointAtom[],
  grid: SpatialGrid,
  cutoff: number,
): { d2: number; point: PointAtom | null } {
  const limitSq = cutoff * cutoff + 1e-9;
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
}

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
export function analyzePocket(objects: DomainObject[], reference: AtomSelection, options: PocketOptions): PocketAnalysis {
  const cutoff = options.cutoff;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Pocket cutoff must be a positive number in Å (got '${String(cutoff)}').`);
  }
  if (cutoff > 100) throw new Error(`Pocket cutoff must be at most 100 Å (got ${cutoff}).`);
  const scope: PocketScope = options.scope ?? 'reference-objects';
  const warnings: string[] = [];
  const refAtoms = [] as { obj: DomainObject; atom: DomainObject['atoms'][number] }[];
  for (const obj of objects) {
    const keys = reference.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) refAtoms.push({ obj, atom });
    }
  }
  if (refAtoms.length === 0) throw new Error('Pocket: reference selection is empty.');
  const refAtomsByObject = new Map<string, { obj: DomainObject; atom: DomainObject['atoms'][number] }[]>();
  for (const ref of refAtoms) {
    const list = refAtomsByObject.get(ref.obj.id);
    if (list) list.push(ref);
    else refAtomsByObject.set(ref.obj.id, [ref]);
  }
  const toPoint = ({ obj, atom }: { obj: DomainObject; atom: DomainObject['atoms'][number] }): PointAtom => ({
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

  let allRefPoints: PointAtom[] = [];
  let allRefGrid: SpatialGrid | null = null;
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

  const matched: {
    obj: DomainObject;
    atom: DomainObject['atoms'][number];
    distance: number;
    refObjectId: string;
    refKey: string;
  }[] = [];
  for (const obj of searchedObjects) {
    // Reference atoms are only excluded inside their own object: a same-named
    // atom of another object is a different atom and stays eligible.
    const refKeysForObj = reference.get(obj.id);
    let refPoints: PointAtom[];
    let refGrid: SpatialGrid;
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

  // Group matched atoms by residue, optionally expanding to whole residues.
  interface Group {
    obj: DomainObject;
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
      // Whole-residue expansion never adds the reference atoms back.
      const refKeys = reference.get(obj.id);
      for (const key of keys) {
        if (refKeys?.has(key)) continue;
        group.memberKeys.add(key);
      }
    } else {
      group.memberKeys.add(atom.key);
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
  return { rows, pocket, warnings, referenceCount: refAtoms.length, searchedObjectIds };
}
