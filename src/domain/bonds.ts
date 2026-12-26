/**
 * Runtime covalent-bond inference used alongside the Mol* bond graph.
 *
 * Mol* uses tight element-pair thresholds (e.g. 1.75 Å for C–C), which drops
 * real, slightly elongated deposited bonds such as the ~1.81 Å CA–C bond in
 * 4HHB. PyMOL keeps those bonds, and selection operators such as `neighbor`
 * and `bound_to` must agree with PyMOL. This pure geometry helper unions with
 * the Mol* graph at load time (bonds are never persisted in project files).
 */

import { buildSpatialGrid } from './spatialGrid';

export interface BondGeometryAtom {
  x: number;
  y: number;
  z: number;
  elem: string;
  chain: string;
  resSeq: number;
  insCode: string;
  name: string;
  altloc: string;
}

export interface BondIndexPair {
  a: number;
  b: number;
}

/** Approximate covalent radii in Ångströms for organic/non-metal elements (metals stay in Mol*'s graph). */
const COVALENT_RADII: Record<string, number> = {
  H: 0.31,
  D: 0.31,
  B: 0.84,
  C: 0.76,
  N: 0.71,
  O: 0.66,
  F: 0.57,
  SI: 1.11,
  P: 1.07,
  S: 1.05,
  CL: 1.02,
  BR: 1.20,
  I: 1.39,
  SE: 1.20,
};

function covalentRadiusOf(elem: string): number {
  return COVALENT_RADII[elem.trim().toUpperCase()] ?? 0;
}

/** PyMOL-compatible tolerance: C–C reaches ~2.075 Å, C–N/C–O ~1.975 Å. */
const BOND_TOLERANCE = 0.52;
const MIN_BOND_DISTANCE_SQ = 0.4 * 0.4;
const MAX_COVALENT_RADIUS = 1.4;
const GRID_CELL = 3.4;

/**
 * Infer covalent bonds from coordinates using Mol*'s `GridLookup3D` and
 * `CovalentRadius`. Metals and elements outside the organic set are left to
 * the Mol* bond graph.
 */
export function inferCovalentBondPairs(atoms: ReadonlyArray<BondGeometryAtom>): BondIndexPair[] {
  const indexed: { origIdx: number; radius: number; atom: BondGeometryAtom }[] = [];
  for (let i = 0; i < atoms.length; i++) {
    const atom = atoms[i]!;
    const radius = covalentRadiusOf(atom.elem);
    if (!radius) continue;
    indexed.push({ origIdx: i, radius, atom });
  }
  if (indexed.length < 2) return [];

  const grid = buildSpatialGrid(
    indexed.map((entry) => entry.atom),
    GRID_CELL,
  );
  const pairs: BondIndexPair[] = [];
  for (let i = 0; i < indexed.length; i++) {
    const aEntry = indexed[i]!;
    const a = aEntry.atom;
    const ra = aEntry.radius;
    const res = grid.find(a.x, a.y, a.z, ra + MAX_COVALENT_RADIUS + BOND_TOLERANCE);
    for (let k = 0; k < res.count; k++) {
      const j = res.indices[k]!;
      if (j <= i) continue;
      const bEntry = indexed[j]!;
      const b = bEntry.atom;
      const rb = bEntry.radius;
      // Conflicting non-empty altlocs belong to mutually exclusive conformations.
      if (a.altloc && b.altloc && a.altloc !== b.altloc) continue;
      // Alternate locations of the same atom are not covalently bonded to each other.
      if (
        a.chain === b.chain &&
        a.resSeq === b.resSeq &&
        a.insCode === b.insCode &&
        a.name === b.name
      ) {
        continue;
      }
      const distSq = res.squaredDistances[k]!;
      const maxDistance = ra + rb + BOND_TOLERANCE;
      if (distSq >= MIN_BOND_DISTANCE_SQ && distSq < maxDistance * maxDistance) {
        pairs.push({ a: aEntry.origIdx, b: bEntry.origIdx });
      }
    }
  }
  return pairs;
}
