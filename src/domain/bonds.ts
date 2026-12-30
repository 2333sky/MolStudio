/**
 * Runtime covalent-bond inference used alongside the Mol* bond graph.
 *
 * Mol* uses tight element-pair thresholds (e.g. 1.75 Å for C–C), which drops
 * real, slightly elongated deposited bonds such as the ~1.81 Å CA–C bond in
 * 4HHB. PyMOL keeps those bonds, and selection operators such as `neighbor`
 * and `bound_to` must agree with PyMOL. This pure geometry helper unions with
 * the Mol* graph at load time (bonds are never persisted in project files).
 */

import { buildSpatialGridFromArrays } from './spatialGrid';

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
  const n = atoms.length;
  if (n < 2) return [];
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  const zs = new Float64Array(n);
  const radii = new Float64Array(n);
  const orig = new Uint32Array(n);
  let m = 0;
  for (let i = 0; i < n; i++) {
    const a = atoms[i]!;
    const r = covalentRadiusOf(a.elem);
    if (!r) continue;
    xs[m] = a.x;
    ys[m] = a.y;
    zs[m] = a.z;
    radii[m] = r;
    orig[m] = i;
    m++;
  }
  if (m < 2) return [];

  const grid = buildSpatialGridFromArrays(xs, ys, zs, m, GRID_CELL);
  const pairs: BondIndexPair[] = [];
  const searchRadius = MAX_COVALENT_RADIUS + BOND_TOLERANCE;
  for (let i = 0; i < m; i++) {
    const ai = orig[i]!;
    const a = atoms[ai]!;
    const ra = radii[i]!;
    const aChain = a.chain;
    const aResSeq = a.resSeq;
    const aIns = a.insCode;
    const aName = a.name;
    const aAlt = a.altloc;
    const res = grid.find(xs[i]!, ys[i]!, zs[i]!, ra + searchRadius);
    const { count, indices, squaredDistances } = res;
    for (let k = 0; k < count; k++) {
      const j = indices[k]!;
      if (j <= i) continue;
      const b = atoms[orig[j]!]!;
      const rb = radii[j]!;
      // Conflicting non-empty altlocs belong to mutually exclusive conformations.
      if (aAlt && b.altloc && aAlt !== b.altloc) continue;
      // Alternate locations of the same atom are not covalently bonded to each other.
      if (aChain === b.chain && aResSeq === b.resSeq && aIns === b.insCode && aName === b.name) {
        continue;
      }
      const distSq = squaredDistances[k]!;
      const maxDistance = ra + rb + BOND_TOLERANCE;
      if (distSq >= MIN_BOND_DISTANCE_SQ && distSq < maxDistance * maxDistance) {
        pairs.push({ a: ai, b: orig[j]! });
      }
    }
  }
  return pairs;
}
