/**
 * Runtime covalent-bond inference used alongside the Mol* bond graph.
 *
 * Mol* uses tight element-pair thresholds (e.g. 1.75 Å for C–C), which drops
 * real, slightly elongated deposited bonds such as the ~1.81 Å CA–C bond in
 * 4HHB. PyMOL keeps those bonds, and selection operators such as `neighbor`
 * and `bound_to` must agree with PyMOL. This pure geometry helper unions with
 * the Mol* graph at load time (bonds are never persisted in project files).
 */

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

/** Approximate covalent radii in Ångströms for common organic elements. */
const COVALENT_RADII: Record<string, number> = {
  H: 0.31,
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

/** PyMOL-compatible tolerance: C–C reaches ~2.075 Å, C–N/C–O ~1.975 Å. */
const BOND_TOLERANCE = 0.52;
// Cell size must cover the largest possible bond cutoff (I–I ≈ 3.30 Å),
// otherwise heavy-element pairs more than one cell apart would be missed
// by the ±1 neighbourhood scan.
const GRID_CELL = 3.4;

/**
 * Infer covalent bonds from coordinates. Elements without a covalent radius
 * entry (e.g. metals) are left to the Mol* bond graph.
 */
export function inferCovalentBondPairs(atoms: ReadonlyArray<BondGeometryAtom>): BondIndexPair[] {
  const grid = new Map<string, number[]>();
  const cellKey = (cx: number, cy: number, cz: number) => `${cx}:${cy}:${cz}`;
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i];
    if (!COVALENT_RADII[a.elem.trim().toUpperCase()]) continue;
    const cx = Math.floor(a.x / GRID_CELL);
    const cy = Math.floor(a.y / GRID_CELL);
    const cz = Math.floor(a.z / GRID_CELL);
    const key = cellKey(cx, cy, cz);
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }

  const pairs: BondIndexPair[] = [];
  for (let i = 0; i < atoms.length; i++) {
    const a = atoms[i];
    const ra = COVALENT_RADII[a.elem.trim().toUpperCase()];
    if (!ra) continue;
    const cx = Math.floor(a.x / GRID_CELL);
    const cy = Math.floor(a.y / GRID_CELL);
    const cz = Math.floor(a.z / GRID_CELL);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const bucket = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const b = atoms[j];
            const rb = COVALENT_RADII[b.elem.trim().toUpperCase()];
            if (!rb) continue;
            // Alternate locations of the same atom are not covalently bonded to each other.
            if (
              a.chain === b.chain &&
              a.resSeq === b.resSeq &&
              a.insCode === b.insCode &&
              a.name === b.name
            ) {
              continue;
            }
            const ddx = a.x - b.x;
            const ddy = a.y - b.y;
            const ddz = a.z - b.z;
            const maxDistance = ra + rb + BOND_TOLERANCE;
            if (ddx * ddx + ddy * ddy + ddz * ddz < maxDistance * maxDistance) {
              pairs.push({ a: i, b: j });
            }
          }
        }
      }
    }
  }
  return pairs;
}
