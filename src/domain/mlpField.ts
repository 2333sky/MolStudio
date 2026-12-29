/**
 * Molecular Lipophilicity Potential (MLP) field (Fauchère–Pliska 1983 atom scale).
 *
 * Reference: Fauchère JL, Pliska V. Eur J Med Chem. 1983;18:369–375.
 * Kernel per grid point (ChimeraX `mlp` convention):
 *   f(r) = Σ_atoms 100 · f_i · exp(−|r − r_atom|)   for |r − r_atom| ≤ maxDistance
 * Hydrogens carry f_i = 0 and are skipped. Grid spacing is 1 Å by default with a
 * 10 Å margin; coordinates are node positions `origin + index * spacing` with
 * node counts `ngrid + 1` (matching `ceil(span / spacing)` rounding to an integer
 * number of intervals).
 *
 * This module is standalone (no React / store imports) and deliberately does not
 * import `hydrophobicityScales.ts` so both can use it without cycles.
 */
import { canonicalJson, sha256Bytes } from './electrostatics/cacheKey';

export const MLP_SCALE_ID = 'mlp';
export const MLP_SCALE_VERSION = '1.0.0';
export const MLP_DOMAIN: readonly [number, number] = Object.freeze([-20, 20]);
export const MLP_DEFAULT_SPACING = 1;
export const MLP_DEFAULT_MAX_DISTANCE = 5;
export const MLP_DEFAULT_GRID_MARGIN = 10;
/** Default in-memory MLP grid byte budget (512 MiB). */
export const MLP_DEFAULT_MAX_GRID_BYTES = 512 * 1024 * 1024;

/** Backbone atomic lipophilicity contributions shared by standard amino acids. */
const BACKBONE_FI: Readonly<Record<string, number>> = {
  C: -0.1002,
  CA: -0.1571,
  N: -0.6149,
  O: -0.0233,
};

function aa(side: Record<string, number>): Record<string, number> {
  return { ...BACKBONE_FI, ...side };
}

/** FIDATA atom lipophilicity parameters keyed by 3-letter residue name and PDB atom name. */
export const MLP_FI_TABLE: Readonly<Record<string, Readonly<Record<string, number>>>> = Object.freeze({
  ALA: aa({ CB: 0.4395 }),
  ARG: aa({ CB: 0.3212, CG: 0.3212, CD: 0.0116, CZ: 0.5142, NE: -0.1425, NH1: -0.5995, NH2: -0.5995 }),
  ASN: aa({ CB: 0.0348, CG: -0.1002, ND2: -0.7185, OD1: -0.0233 }),
  ASP: aa({ CB: 0.0348, CG: -0.1002, OD1: -0.4087, OD2: -0.4087 }),
  CYS: aa({ CB: 0.0116, SG: 0.511 }),
  GLN: aa({ CB: 0.3212, CG: 0.0348, CD: -0.1002, NE2: -0.7185, OE1: -0.0233 }),
  GLU: aa({ CB: 0.3212, CG: 0.0348, CD: -0.1002, OE1: -0.4087, OE2: -0.4087 }),
  GLY: { ...BACKBONE_FI, CA: -0.2018 },
  HIS: aa({ CB: 0.0348, CG: 0.2361, CD2: 0.5185, CE1: 0.1443, ND1: -0.266, NE2: -0.266 }),
  ILE: aa({ CB: -0.0015, CG1: 0.4562, CG2: 0.642, CD1: 0.642 }),
  LEU: aa({ CB: 0.3212, CG: 0.066, CD1: 0.642, CD2: 0.642 }),
  LYS: aa({ CB: 0.3212, CG: 0.4562, CD: 0.4562, CE: 0.0116, NZ: -0.8535 }),
  MET: aa({ CB: 0.3212, CG: 0.0116, CE: 0.1023, SD: 0.5906 }),
  PHE: aa({ CB: 0.3212, CG: 0.1492, CD1: 0.305, CD2: 0.305, CE1: 0.305, CE2: 0.305, CZ: 0.305 }),
  PRO: aa({ CB: 0.3212, CG: 0.3212, CD: 0.0116, N: -0.5113 }),
  SER: aa({ CB: 0.0116, OG: -0.4603 }),
  THR: aa({ CB: -0.0514, CG2: 0.4395, OG1: -0.4603 }),
  TRP: aa({
    CB: 0.0348,
    CG: 0.1492,
    CD1: 0.5185,
    CD2: 0.1492,
    CE2: 0.1539,
    CE3: 0.305,
    CH2: 0.305,
    CZ2: 0.305,
    CZ3: 0.305,
    NE1: 0.0223,
  }),
  TYR: aa({ CB: 0.3212, CG: 0.1492, CD1: 0.305, CD2: 0.305, CE1: 0.305, CE2: 0.305, CZ: 0.1539, OH: -0.1163 }),
  VAL: aa({ CB: -0.0015, CG1: 0.642, CG2: 0.642 }),
  // Common modified / cap residues.
  MSE: aa({ CB: 0.3212, CG: 0.0116, CE: 0.1023, SE: 0.6601 }),
  HYP: aa({ CB: 0.3212, CG: -0.0504, CD: 0.0116, N: -0.5113, OD1: -0.4603 }),
  PCA: { ...BACKBONE_FI, CB: 0.3212, CG: 0.0348, CD: -0.1002, OE: -0.0233 },
  ACE: { C: -0.1002, CH3: 0.0099, O: -0.0233 },
  NME: { N: -0.6149, C: 0.1023 },
  NH2: { N: -0.7185 },
  UNK: { ...BACKBONE_FI },
});

export interface MlpAtomInput {
  resn: string;
  name?: string;
  elem?: string;
  x: number;
  y: number;
  z: number;
  isHydrogen?: boolean;
}

function cleanAtomName(name: string): string {
  return name
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/^\d+/, '')
    .toUpperCase();
}

export function isHydrogenAtom(atom: { name?: string; elem?: string; isHydrogen?: boolean }): boolean {
  if (atom.isHydrogen) return true;
  const el = (atom.elem ?? '').trim().toUpperCase();
  if (el === 'H' || el === 'D') return true;
  const n = cleanAtomName(atom.name ?? '');
  return n.startsWith('H') || n.startsWith('D');
}

/** Per-atom lipophilicity parameter f_i (0 for hydrogens and unknown atoms). */
export function mlpFiForAtom(resn: string, atomName: string, elem?: string): number {
  if (isHydrogenAtom({ name: atomName, elem })) return 0;
  const table = MLP_FI_TABLE[String(resn ?? '').trim().toUpperCase()];
  if (!table) return 0;
  const clean = cleanAtomName(atomName);
  const v = table[clean];
  return typeof v === 'number' ? v : 0;
}

export function isMlpMappedResidue(resn: string): boolean {
  const table = MLP_FI_TABLE[String(resn ?? '').trim().toUpperCase()];
  if (!table) return false;
  return Object.keys(table).some((k) => table[k] !== 0);
}

/** Mean non-hydrogen f_i for a residue (used by residue-level summary helpers). */
export function mlpMeanFiForResidue(resn: string): number {
  const table = MLP_FI_TABLE[String(resn ?? '').trim().toUpperCase()];
  if (!table) return 0;
  const vals = Object.values(table).filter((v) => v !== 0);
  if (!vals.length) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

export interface MlpField {
  origin: [number, number, number];
  /** Isotropic grid spacing in Å. */
  spacing: number;
  /** Number of nodes along x, y, z (`ngrid + 1`). */
  dimensions: [number, number, number];
  /** Node-major values indexed `(i * ny + j) * nz + k`. */
  values: Float32Array;
}

export interface ComputeMlpOptions {
  spacing?: number;
  maxDistance?: number;
  gridMargin?: number;
  /** Maximum grid allocation size in bytes (default 512 MiB). Never lowers spacing. */
  maxGridBytes?: number;
}

export const MLP_SHRINK_HINT =
  'Shrink the MLP target range or increase grid spacing; grid resolution is never reduced silently.';

function budgetError(detail: string): Error {
  return new Error(`MLP grid allocation rejected: ${detail}. ${MLP_SHRINK_HINT}`);
}

/**
 * Compute the MLP scalar field on a regular grid covering `atoms` (non-hydrogen,
 * `f_i ≠ 0`) with `gridMargin` Å padding, matching ChimeraX `mlp` grid centering.
 */
export function computeMlpField(
  atoms: readonly MlpAtomInput[],
  options: ComputeMlpOptions = {},
): MlpField {
  const spacing = options.spacing ?? MLP_DEFAULT_SPACING;
  const maxDistance = options.maxDistance ?? MLP_DEFAULT_MAX_DISTANCE;
  const gridMargin = options.gridMargin ?? MLP_DEFAULT_GRID_MARGIN;
  if (!(spacing > 0) || !Number.isFinite(spacing)) {
    throw budgetError('grid spacing must be a finite positive number');
  }
  if (!Number.isFinite(maxDistance) || maxDistance < 0 || !Number.isFinite(gridMargin) || gridMargin < 0) {
    throw budgetError('maxDistance and gridMargin must be finite non-negative numbers');
  }
  const maxGridBytes = options.maxGridBytes ?? MLP_DEFAULT_MAX_GRID_BYTES;
  if (!Number.isFinite(maxGridBytes) || maxGridBytes <= 0) {
    throw budgetError('maxGridBytes budget must be a finite positive number');
  }

  const active: Array<{ x: number; y: number; z: number; fi: number }> = [];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const a of atoms) {
    const fi = mlpFiForAtom(a.resn, a.name ?? '', a.elem ?? (a.isHydrogen ? 'H' : undefined));
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) continue;
    if (fi !== 0) active.push({ x: a.x, y: a.y, z: a.z, fi });
    if (a.x < minX) minX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.z < minZ) minZ = a.z;
    if (a.x > maxX) maxX = a.x;
    if (a.y > maxY) maxY = a.y;
    if (a.z > maxZ) maxZ = a.z;
  }
  if (
    !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) || !Number.isFinite(maxY) || !Number.isFinite(maxZ)
  ) {
    throw new Error('No atoms with finite coordinates available to compute an MLP field.');
  }

  const bounds: Array<{ lo: number; n: number }> = [];
  for (const [loRaw, hiRaw] of [
    [minX - gridMargin, maxX + gridMargin],
    [minY - gridMargin, maxY + gridMargin],
    [minZ - gridMargin, maxZ + gridMargin],
  ]) {
    if (!Number.isFinite(loRaw) || !Number.isFinite(hiRaw)) {
      throw budgetError('non-finite bounding coordinates');
    }
    const span = hiRaw - loRaw;
    if (!Number.isFinite(span)) {
      throw budgetError('non-finite coordinate span');
    }
    const rem = span % spacing;
    const adjustment = (rem === 0 ? 0 : (spacing - rem) % spacing) / 2;
    const lo = loRaw - adjustment;
    const hi = hiRaw + adjustment;
    const ngrid = Math.round((hi - lo) / spacing);
    const n = ngrid + 1;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || !Number.isSafeInteger(ngrid) || ngrid < 0 || !Number.isSafeInteger(n) || n < 1) {
      throw budgetError('grid node count is not a positive safe integer');
    }
    bounds.push({ lo, n });
  }

  const [ox, oy, oz] = [bounds[0]!.lo, bounds[1]!.lo, bounds[2]!.lo];
  const [nx, ny, nz] = [bounds[0]!.n, bounds[1]!.n, bounds[2]!.n];
  const total = nx * ny * nz;
  const bytes = total * 4;
  if (!Number.isSafeInteger(total) || total <= 0 || total > 0xffffffff || !Number.isSafeInteger(bytes)) {
    throw budgetError(`grid dimensions ${nx}×${ny}×${nz} overflow safe allocation limits`);
  }
  if (bytes > maxGridBytes) {
    throw budgetError(
      `grid ${nx}×${ny}×${nz} requires ${(bytes / (1024 * 1024)).toFixed(2)} MiB, exceeding the byte budget of ${(maxGridBytes / (1024 * 1024)).toFixed(2)} MiB`,
    );
  }
  const values = new Float32Array(total);
  const maxD2 = maxDistance * maxDistance;
  const strideX = ny * nz;

  for (const atom of active) {
    const iMin = Math.max(0, Math.ceil((atom.x - maxDistance - ox) / spacing));
    const iMax = Math.min(nx - 1, Math.floor((atom.x + maxDistance - ox) / spacing));
    const jMin = Math.max(0, Math.ceil((atom.y - maxDistance - oy) / spacing));
    const jMax = Math.min(ny - 1, Math.floor((atom.y + maxDistance - oy) / spacing));
    const kMin = Math.max(0, Math.ceil((atom.z - maxDistance - oz) / spacing));
    const kMax = Math.min(nz - 1, Math.floor((atom.z + maxDistance - oz) / spacing));
    const weight = 100 * atom.fi;
    for (let i = iMin; i <= iMax; i++) {
      const dx = ox + i * spacing - atom.x;
      const dx2 = dx * dx;
      const xo = i * strideX;
      for (let j = jMin; j <= jMax; j++) {
        const dy = oy + j * spacing - atom.y;
        const dxy2 = dx2 + dy * dy;
        const xyo = xo + j * nz;
        for (let k = kMin; k <= kMax; k++) {
          const dz = oz + k * spacing - atom.z;
          const d2 = dxy2 + dz * dz;
          if (d2 > maxD2) continue;
          values[xyo + k] += weight * Math.exp(-Math.sqrt(d2));
        }
      }
    }
  }

  return { origin: [ox, oy, oz], spacing, dimensions: [nx, ny, nz], values };
}

/** Trilinear interpolation of an MLP field; returns NaN outside node extents (1e-4 Å tolerance). */
export function sampleMlpField(field: MlpField, x: number, y: number, z: number): number {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return NaN;
  const [nx, ny, nz] = field.dimensions;
  const s = field.spacing;
  const [ox, oy, oz] = field.origin;
  const tol = 1e-4;
  if (
    x < ox - tol || x > ox + (nx - 1) * s + tol ||
    y < oy - tol || y > oy + (ny - 1) * s + tol ||
    z < oz - tol || z > oz + (nz - 1) * s + tol
  ) {
    return NaN;
  }
  const fx = Math.min(Math.max((x - ox) / s, 0), nx - 1);
  const fy = Math.min(Math.max((y - oy) / s, 0), ny - 1);
  const fz = Math.min(Math.max((z - oz) / s, 0), nz - 1);
  const x0 = nx > 1 ? Math.min(Math.floor(fx), nx - 2) : 0;
  const y0 = ny > 1 ? Math.min(Math.floor(fy), ny - 2) : 0;
  const z0 = nz > 1 ? Math.min(Math.floor(fz), nz - 2) : 0;
  const x1 = nx > 1 ? x0 + 1 : 0;
  const y1 = ny > 1 ? y0 + 1 : 0;
  const z1 = nz > 1 ? z0 + 1 : 0;
  const tx = fx - x0, ty = fy - y0, tz = fz - z0;
  const v = field.values;
  const sx = ny * nz;
  const c000 = v[x0 * sx + y0 * nz + z0] ?? 0;
  const c001 = v[x0 * sx + y0 * nz + z1] ?? 0;
  const c010 = v[x0 * sx + y1 * nz + z0] ?? 0;
  const c011 = v[x0 * sx + y1 * nz + z1] ?? 0;
  const c100 = v[x1 * sx + y0 * nz + z0] ?? 0;
  const c101 = v[x1 * sx + y0 * nz + z1] ?? 0;
  const c110 = v[x1 * sx + y1 * nz + z0] ?? 0;
  const c111 = v[x1 * sx + y1 * nz + z1] ?? 0;
  const c00 = c000 * (1 - tx) + c100 * tx;
  const c01 = c001 * (1 - tx) + c101 * tx;
  const c10 = c010 * (1 - tx) + c110 * tx;
  const c11 = c011 * (1 - tx) + c111 * tx;
  const c0 = c00 * (1 - ty) + c10 * ty;
  const c1 = c01 * (1 - ty) + c11 * ty;
  return c0 * (1 - tz) + c1 * tz;
}

/**
 * Content-addressed key over complete geometry metadata and every Float32 value
 * (no stride sampling), prefixed `mlp:v2:` so legacy `mlp:<8hex>` keys never collide.
 */
export function mlpGridStorageKey(field: MlpField): string {
  const metaJson = canonicalJson({
    version: 2,
    origin: [field.origin[0], field.origin[1], field.origin[2]],
    spacing: field.spacing,
    dimensions: [field.dimensions[0], field.dimensions[1], field.dimensions[2]],
  });
  const metaBytes = new TextEncoder().encode(metaJson);
  const valBytes = new Uint8Array(
    field.values.buffer,
    field.values.byteOffset,
    field.values.byteLength,
  );
  const combined = new Uint8Array(metaBytes.length + 1 + valBytes.length);
  combined.set(metaBytes, 0);
  combined[metaBytes.length] = 0;
  combined.set(valBytes, metaBytes.length + 1);
  return `mlp:v2:${sha256Bytes(combined)}`;
}

/**
 * Validate field geometry/length and, for `mlp:` content-addressed keys, verify
 * the full content digest matches `fieldKey` (legacy `mlp:<hash>` keys never match).
 */
export function isMlpFieldConsistentWithKey(
  field: MlpField | undefined,
  fieldKey: string,
): field is MlpField {
  if (!field || !Array.isArray(field.dimensions) || field.dimensions.length !== 3) return false;
  const [nx, ny, nz] = field.dimensions;
  if (![nx, ny, nz].every((n) => Number.isSafeInteger(n) && n >= 1)) return false;
  const total = nx * ny * nz;
  if (!Number.isSafeInteger(total) || !field.values || field.values.length !== total) return false;
  if (!Number.isFinite(field.spacing) || field.spacing <= 0) return false;
  if (
    !Array.isArray(field.origin) ||
    field.origin.length !== 3 ||
    !field.origin.every((n) => Number.isFinite(n))
  ) {
    return false;
  }
  if (fieldKey.startsWith('mlp:') && mlpGridStorageKey(field) !== fieldKey) return false;
  return true;
}

const MAX_MLP_GRIDS = 4;
const mlpGrids = new Map<string, MlpField>();
const pinnedMlpGrids = new Set<string>();

export function putMlpGrid(field: MlpField, key?: string): string {
  const k = key ?? mlpGridStorageKey(field);
  if (mlpGrids.has(k)) mlpGrids.delete(k);
  mlpGrids.set(k, field);
  while (mlpGrids.size > MAX_MLP_GRIDS) {
    let victim: string | undefined;
    for (const candidate of mlpGrids.keys()) {
      if (!pinnedMlpGrids.has(candidate)) {
        victim = candidate;
        break;
      }
    }
    if (!victim) break;
    mlpGrids.delete(victim);
  }
  return k;
}

export function getMlpGrid(key: string): MlpField | undefined {
  return mlpGrids.get(key);
}

export function pinMlpGrid(key: string): void {
  if (mlpGrids.has(key)) pinnedMlpGrids.add(key);
}

export function unpinMlpGrid(key: string): void {
  pinnedMlpGrids.delete(key);
}

export function clearMlpGrids(): void {
  mlpGrids.clear();
  pinnedMlpGrids.clear();
}
