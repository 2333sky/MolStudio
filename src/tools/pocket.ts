import { AtomSelection, addKeys, residueKeyOf } from '../domain/atoms';
import type { DomainObject } from '../domain/state';

export interface PocketOptions {
  cutoff: number;
  heavyOnly: boolean;
  byres: boolean;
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
}

export interface PocketAnalysis {
  rows: PocketResidueRow[];
  pocket: AtomSelection;
  warnings: string[];
  referenceCount: number;
}

interface PointAtom {
  key: string;
  x: number;
  y: number;
  z: number;
}

function minDistanceSq(atom: PointAtom, points: PointAtom[]): number {
  let best = Infinity;
  for (const p of points) {
    const dx = atom.x - p.x;
    const dy = atom.y - p.y;
    const dz = atom.z - p.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < best) best = d2;
  }
  return best;
}

/**
 * Compute binding-pocket residues around a reference selection across all objects.
 * Environment atoms are polymer atoms (fallback: all non-reference atoms) within `cutoff` Å
 * of the reference heavy atoms. Reference atoms are always excluded from the pocket.
 */
export function analyzePocket(objects: DomainObject[], reference: AtomSelection, options: PocketOptions): PocketAnalysis {
  const cutoff = options.cutoff;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Pocket cutoff must be a positive number in Å (got '${String(cutoff)}').`);
  }
  if (cutoff > 100) throw new Error(`Pocket cutoff must be at most 100 Å (got ${cutoff}).`);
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
  let refPointAtoms = refAtoms;
  if (options.heavyOnly) {
    const heavy = refAtoms.filter((a) => !a.atom.isHydrogen);
    if (heavy.length === 0) {
      warnings.push('Reference selection contains no heavy atoms; using all reference atoms as reference.');
    } else {
      refPointAtoms = heavy;
    }
  }
  const refPoints: PointAtom[] = refPointAtoms.map(({ atom }) => ({ key: atom.key, x: atom.x, y: atom.y, z: atom.z }));
  const refKeySet = new Set(refAtoms.map(({ atom }) => atom.key));

  const candidateObjects = objects.filter((o) => o.atoms.length > 0);
  const hasPolymer = candidateObjects.some((o) => o.atoms.some((a) => a.isPolymer));
  const matched: { obj: DomainObject; atom: DomainObject['atoms'][number]; distance: number }[] = [];
  for (const obj of candidateObjects) {
    const refKeysForObj = reference.get(obj.id);
    for (const atom of obj.atoms) {
      if (refKeysForObj?.has(atom.key) ?? refKeySet.has(atom.key)) continue;
      if (hasPolymer && !atom.isPolymer) continue;
      if (options.heavyOnly && atom.isHydrogen) continue;
      const d2 = minDistanceSq(atom, refPoints);
      if (d2 <= cutoff * cutoff + 1e-9) matched.push({ obj, atom, distance: Math.sqrt(d2) });
    }
  }
  if (!hasPolymer) warnings.push('No polymer atoms found; using all non-reference atoms as the environment.');
  if (matched.length === 0) {
    warnings.push(`No environment atoms lie within ${cutoff} Å of the reference selection.`);
    return { rows: [], pocket: new Map(), warnings, referenceCount: refAtoms.length };
  }

  // Group matched atoms by residue, optionally expanding to whole residues.
  interface Group {
    obj: DomainObject;
    chain: string;
    resi: string;
    resn: string;
    residueKey: string;
    minDistance: number;
    memberKeys: Set<string>;
  }
  const groups = new Map<string, Group>();
  const fullResidueCache = new Map<string, string[]>();
  for (const { obj, atom, distance } of matched) {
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
        memberKeys: new Set(),
      };
      groups.set(groupKey, group);
    }
    if (distance < group.minDistance) group.minDistance = distance;
    if (options.byres) {
      let keys = fullResidueCache.get(groupKey);
      if (!keys) {
        keys = [];
        for (const other of obj.atoms) {
          if ((other.residueKey || residueKeyOf(other.chain, other.resi)) === residueKey) keys.push(other.key);
        }
        fullResidueCache.set(groupKey, keys);
      }
      for (const key of keys) {
        if (!(reference.get(obj.id)?.has(key) ?? false)) group.memberKeys.add(key);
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
    });
  }
  return { rows, pocket, warnings, referenceCount: refAtoms.length };
}
