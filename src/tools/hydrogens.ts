/**
 * Template + valence protonation engine (PyMOL-style `h_add`).
 *
 * Standard amino acids at pH 7 use fixed protonation templates (charged
 * LYS/ARG, deprotonated ASP/GLU); water gets two hydrogens. Everything else
 * (ligands, modified polymers, nucleic acids) falls back to Mol*'s ValenceModel
 * or valence rules with formal/distance bond orders.
 *
 * Metal-coordination-aware default heuristic (three conceptual layers):
 *  1. Coordination perception (`findMetalCoordinatingDonors`): geometric N/O/S
 *     donors within [1.5, 3.0] Å of a metal atom (altloc-compatible) — computed
 *     geometrically so results are identical whether or not `bonds` contains
 *     metal coordination edges. Metal neighbors are excluded from covalent
 *     `heavy`/`existingH`/`orders`/`dirs` so they are never mistaken for
 *     hydrogens or covalent bond directions.
 *  2. Target H / tautomer assignment: coordinating His uses HID-like tautomer
 *     when NE2 coordinates (ND1 gets HD1, NE2 gets 0 H); ND1-coordinating His
 *     (with NE2 not coordinating) keeps NE2 protonated (HE2, ND1 = 0 H); both
 *     coordinating -> both 0 H + warning. Coordinating CYS SG is treated as
 *     thiolate (0 H; formal charge is not modeled on AtomRecord — user override
 *     / microstate model deferred to #27). Non-coordinating His/Cys unchanged.
 *  3. 3D placement: existing standard bond lengths and hydrogenDirections
 *     geometry (water 104.5°, away from nearby metal ions).
 *
 * Geometry: sp/sp2/sp3 hybridization is inferred from bond orders and
 * coordination; new N–H/C–H/O–H/S–H bonds use standard lengths and ideal
 * tetrahedral/trigonal/linear directions completed from the existing heavy
 * neighbor frame.
 */
import type { AtomBond, AtomRecord } from '../domain/atoms';
import { SOLVENT_RESN } from '../domain/atoms';
import type { Vec3 } from '../domain/rigid';
import { buildSpatialGrid, type SpatialGrid } from '../domain/spatialGrid';

export interface HydrogenPlacement {
  parentKey: string;
  /** Parent atom serial (`_atom_site.id`), 0 when absent. */
  parentId: number;
  parentName: string;
  chain: string;
  /** Altloc of the parent atom (propagated to appended H rows for altloc isolation). */
  altloc?: string;
  resSeq: number;
  insCode: string;
  resn: string;
  segi: string;
  name: string;
  x: number;
  y: number;
  z: number;
  polymer: boolean;
  solvent: boolean;
}

/** Standard amino-acid protonation at pH 7 (atom name → hydrogen count). */
const AA_TEMPLATE: Record<string, Record<string, number>> = {
  ALA: { N: 1, CA: 1, CB: 3 },
  ARG: { N: 1, CA: 1, CB: 2, CG: 2, CD: 2, NE: 1, NH1: 2, NH2: 2 },
  ASN: { N: 1, CA: 1, CB: 2, ND2: 2 },
  ASP: { N: 1, CA: 1, CB: 2 },
  CYS: { N: 1, CA: 1, CB: 2, SG: 1 },
  GLN: { N: 1, CA: 1, CB: 2, CG: 2, NE2: 2 },
  GLU: { N: 1, CA: 1, CB: 2, CG: 2 },
  GLY: { N: 1, CA: 2 },
  HIS: { N: 1, CA: 1, CB: 2, CD2: 1, CE1: 1, NE2: 1, ND1: 0 },
  ILE: { N: 1, CA: 1, CB: 1, CG1: 2, CG2: 3, CD1: 3 },
  LEU: { N: 1, CA: 1, CB: 2, CG: 1, CD1: 3, CD2: 3 },
  LYS: { N: 1, CA: 1, CB: 2, CG: 2, CD: 2, CE: 2, NZ: 3 },
  MET: { N: 1, CA: 1, CB: 2, CG: 2, CE: 3 },
  PHE: { N: 1, CA: 1, CB: 2, CD1: 1, CD2: 1, CE1: 1, CE2: 1, CZ: 1 },
  PRO: { N: 0, CA: 1, CB: 2, CG: 2, CD: 2 },
  SER: { N: 1, CA: 1, CB: 2, OG: 1 },
  THR: { N: 1, CA: 1, CB: 1, OG1: 1, CG2: 3 },
  TRP: { N: 1, CA: 1, CB: 2, CD1: 1, NE1: 1, CE3: 1, CZ2: 1, CZ3: 1, CH2: 1 },
  TYR: { N: 1, CA: 1, CB: 2, CD1: 1, CD2: 1, CE1: 1, CE2: 1, OH: 1 },
  VAL: { N: 1, CA: 1, CB: 1, CG1: 3, CG2: 3 },
};

const VALENCE: Record<string, number> = { C: 4, N: 3, O: 2, S: 2 };
/** Metal elements (aligned with `src/selection/evaluate.ts` METAL_ELEMENTS; P and halogens are not metals). */
const METAL_ELEMENTS = new Set([
  'LI', 'NA', 'K', 'RB', 'CS', 'BE', 'MG', 'CA', 'SR', 'BA',
  'SC', 'TI', 'V', 'CR', 'MN', 'FE', 'CO', 'NI', 'CU', 'ZN',
  'Y', 'ZR', 'NB', 'MO', 'TC', 'RU', 'RH', 'PD', 'AG', 'CD',
  'AL', 'GA', 'IN', 'SN', 'TL', 'PB', 'BI',
  'LA', 'CE', 'PR', 'ND', 'SM', 'EU', 'GD', 'TB', 'DY', 'HO', 'ER', 'TM', 'YB', 'LU',
  'HF', 'TA', 'W', 'RE', 'OS', 'IR', 'PT', 'AU', 'HG', 'U',
]);
function isMetalElem(elem: string): boolean {
  return METAL_ELEMENTS.has(elem.toUpperCase());
}
/**
 * Geometric metal-coordination donor window (Å). Upper bound 3.0 matches Mol*'s
 * `ContactProviderParams['metal-coordination']` `distanceMax` default (not the
 * 4.0 Å NeighborSearch count window); lower bound excludes overlaps.
 */
const METAL_COORD_MIN_DISTANCE = 1.5;
const METAL_COORD_MAX_DISTANCE = 3.0;
const METAL_COORD_MIN_SQ = METAL_COORD_MIN_DISTANCE * METAL_COORD_MIN_DISTANCE;
const METAL_COORD_MAX_SQ = METAL_COORD_MAX_DISTANCE * METAL_COORD_MAX_DISTANCE;
const H_LENGTH: Record<string, number> = { C: 1.09, N: 1.01, O: 0.97, S: 1.34 };
/**
 * C(prev)–N distance ceiling (Å) treated as peptide connectivity when the bond
 * graph lacks the C–N edge. Peptide C–N is ~1.33 Å (1UBQ 1.28–1.36 Å; 1CA2
 * THR125–LYS127 1.75 Å), whereas nonbonded C···N contacts exceed ~2.6 Å.
 */
const PEPTIDE_CN_MAX_DISTANCE = 1.95;
const PEPTIDE_CN_MAX_DISTANCE_SQ = PEPTIDE_CN_MAX_DISTANCE * PEPTIDE_CN_MAX_DISTANCE;
const PEPTIDE_CN_MIN_DISTANCE_SQ = 0.4 * 0.4;
/** Typical single-bond lengths for bond-order estimation (Å). */
const SINGLE_LENGTH: Record<string, number> = {
  CC: 1.54, CN: 1.47, CO: 1.43, CS: 1.82,
  NN: 1.45, NO: 1.4, OO: 1.48, OS: 1.65, SS: 2.05,
};

function isHeavy(a: AtomRecord): boolean {
  return a.elem !== 'H' && a.elem !== 'D';
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}
function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}
function scale(a: Vec3, s: number): Vec3 {
  return [a[0] * s, a[1] * s, a[2] * s];
}
function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function norm(a: Vec3): number {
  return Math.sqrt(dot(a, a));
}
function unit(a: Vec3): Vec3 {
  const n = norm(a);
  return n < 1e-9 ? [1, 0, 0] : scale(a, 1 / n);
}
function pos(a: AtomRecord): Vec3 {
  return [a.x, a.y, a.z];
}
function dist(a: AtomRecord, b: AtomRecord): number {
  return norm(sub(pos(a), pos(b)));
}

/** Distance-based bond order: 3 / 2 / 1.5 (aromatic) / 1. */
function bondOrder(a: AtomRecord, b: AtomRecord): number {
  const pair = [a.elem.toUpperCase(), b.elem.toUpperCase()].sort().join('');
  const single = SINGLE_LENGTH[pair];
  if (!single) return 1;
  const r = dist(a, b) / single;
  if (r < 0.82) return 3;
  if (r < 0.88) return 2;
  if (r < 0.96) return 1.5;
  return 1;
}

/** A perpendicular frame around a unit direction. */
function perpendicular(u: Vec3): { p: Vec3; q: Vec3 } {
  const helper: Vec3 = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const p = unit(cross(u, helper));
  const q = unit(cross(u, p));
  return { p, q };
}

const TET = Math.acos(-1 / 3); // 109.47°

/**
 * Directions for `k` new hydrogens around a center with existing heavy
 * neighbor unit directions `dirs`, honoring the hybridization geometry.
 */
function hydrogenDirections(
  dirs: Vec3[],
  k: number,
  geometry: 'linear' | 'trigonal' | 'tetrahedral',
  waterAngle: boolean,
): Vec3[] {
  if (k <= 0) return [];
  const m = dirs.length;
  if (m === 0) {
    if (k === 1) return [[1, 0, 0]];
    if (k === 2) {
      const angle = waterAngle ? (104.5 * Math.PI) / 180 : geometry === 'trigonal' ? (2 * Math.PI) / 3 : TET;
      const c = Math.cos(angle / 2);
      const s = Math.sin(angle / 2);
      return [
        [c, s, 0],
        [c, -s, 0],
      ];
    }
    const t = 1 / Math.sqrt(3);
    const tetra: Vec3[] = [
      [t, t, t],
      [t, -t, -t],
      [-t, t, -t],
      [-t, -t, t],
    ];
    return tetra.slice(0, k);
  }
  if (m === 1) {
    const u = dirs[0];
    if (geometry === 'linear') return [scale(u, -1)];
    const { p, q } = perpendicular(u);
    if (geometry === 'trigonal') {
      const c = Math.cos((2 * Math.PI) / 3);
      const s = Math.sin((2 * Math.PI) / 3);
      const out: Vec3[] = [];
      for (let i = 0; i < k; i++) {
        const sign = i === 1 ? -1 : 1;
        out.push(add(scale(u, c), scale(p, s * sign)));
      }
      return out;
    }
    // Tetrahedral cone at 109.47° from u, azimuths 120° apart.
    const c = -1 / 3;
    const r = Math.sqrt(8) / 3;
    const out: Vec3[] = [];
    for (let i = 0; i < k; i++) {
      const theta = (i * 2 * Math.PI) / 3;
      out.push(add(scale(u, c), add(scale(p, r * Math.cos(theta)), scale(q, r * Math.sin(theta)))));
    }
    return out;
  }
  if (m === 2) {
    const [u1, u2] = dirs;
    const sum = add(u1, u2);
    const bisector = norm(sum) < 1e-6 ? perpendicular(u1).p : scale(unit(sum), -1);
    if (geometry === 'trigonal' || geometry === 'linear') return [bisector];
    const crossVec = cross(u1, u2);
    const n = norm(crossVec) < 1e-6 ? perpendicular(u1).p : unit(crossVec);
    const half = Math.acos(Math.min(1, Math.max(-1, dot(u1, u2)))) / 2;
    const a = Math.min(1, 1 / (3 * Math.cos(half)));
    const b = Math.sqrt(Math.max(0, 1 - a * a));
    if (k === 1) return [add(scale(bisector, a), scale(n, b))];
    return [add(scale(bisector, a), scale(n, b)), add(scale(bisector, a), scale(n, -b))];
  }
  if (m === 3 && k >= 1) {
    return [scale(unit(add(add(dirs[0], dirs[1]), dirs[2])), -1)];
  }
  return [];
}

function geometryOf(orders: number[], total: number): 'linear' | 'trigonal' | 'tetrahedral' {
  if (orders.some((o) => o >= 2.5) || total === 2) return 'linear';
  if (orders.some((o) => o >= 1.5) || total === 3) return 'trigonal';
  return 'tetrahedral';
}

/** PDB-style hydrogen names for a heavy parent, unique within its residue. */
function hydrogenNames(parent: AtomRecord, k: number, terminal: boolean, used: Set<string>): string[] {
  const out: string[] = [];
  const claim = (name: string): string => {
    let candidate = name;
    let suffix = 2;
    while (used.has(candidate)) candidate = `${name}${suffix++}`;
    used.add(candidate);
    return candidate;
  };
  if (parent.isPolymer && parent.name === 'N' && AA_TEMPLATE[parent.resn]) {
    if (terminal) {
      for (let i = 1; i <= k; i++) out.push(claim(`H${i}`));
    } else {
      out.push(claim('H'));
    }
    return out;
  }
  if (parent.isSolvent) {
    for (let i = 1; i <= k; i++) out.push(claim(`H${i}`));
    return out;
  }
  const base = 'H' + parent.name.replace(/^\d+/, '').slice(1);
  const isAmideOrGuanidinium =
    parent.isPolymer &&
    ((parent.resn === 'ASN' && parent.name === 'ND2') ||
      (parent.resn === 'GLN' && parent.name === 'NE2') ||
      (parent.resn === 'ARG' && (parent.name === 'NH1' || parent.name === 'NH2')));
  if (k === 1) out.push(claim(base));
  else if (k === 2 && isAmideOrGuanidinium) {
    out.push(claim(`${base}1`));
    out.push(claim(`${base}2`));
  } else if (k === 2) {
    out.push(claim(`${base}2`));
    out.push(claim(`${base}3`));
  } else {
    for (let i = 1; i <= k; i++) out.push(claim(`${base}${i}`));
  }
  return out;
}

interface PeptideChainIndex {
  residuesByChain: Map<string, { resSeq: number; insCode: string }[]>;
  cGrid: SpatialGrid;
  cAtoms: AtomRecord[];
}

function compareResidueOrder(a: { resSeq: number; insCode: string }, b: { resSeq: number; insCode: string }): number {
  if (a.resSeq !== b.resSeq) return a.resSeq - b.resSeq;
  return a.insCode < b.insCode ? -1 : a.insCode > b.insCode ? 1 : 0;
}

function buildPeptideChainIndex(atoms: ReadonlyArray<AtomRecord>): PeptideChainIndex {
  const dedup = new Map<string, Map<string, { resSeq: number; insCode: string }>>();
  const cAtoms: AtomRecord[] = [];
  for (const a of atoms) {
    if (!a.isPolymer) continue;
    let byKey = dedup.get(a.chain);
    if (!byKey) {
      byKey = new Map();
      dedup.set(a.chain, byKey);
    }
    if (!byKey.has(a.residueKey)) byKey.set(a.residueKey, { resSeq: a.resSeq, insCode: a.insCode || '' });
    if (a.name.trim().toUpperCase() === 'C' && a.elem.trim().toUpperCase() === 'C') cAtoms.push(a);
  }
  const residuesByChain = new Map<string, { resSeq: number; insCode: string }[]>();
  for (const [chain, byKey] of dedup) {
    residuesByChain.set(chain, [...byKey.values()].sort(compareResidueOrder));
  }
  return { residuesByChain, cGrid: buildSpatialGrid(cAtoms, 4.0), cAtoms };
}

/** True iff a polymer residue earlier in `(resSeq, insCode)` order exists in the same chain. */
function hasChainPredecessor(
  atom: AtomRecord,
  index: PeptideChainIndex,
): boolean {
  const list = index.residuesByChain.get(atom.chain);
  if (!list || list.length === 0) return false;
  const target = { resSeq: atom.resSeq, insCode: atom.insCode || '' };
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareResidueOrder(list[mid]!, target) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0;
}

/** Geometric peptide C–N connectivity to another residue's backbone C (compatible altloc). */
function hasPeptideCarbonNeighbor(atom: AtomRecord, index: PeptideChainIndex): boolean {
  if (index.cGrid.count === 0) return false;
  const res = index.cGrid.find(atom.x, atom.y, atom.z, PEPTIDE_CN_MAX_DISTANCE);
  for (let k = 0; k < res.count; k++) {
    const c = index.cAtoms[res.indices[k]!];
    if (!c || c.residueKey === atom.residueKey) continue;
    if (atom.altloc && c.altloc && atom.altloc !== c.altloc) continue;
    const dx = atom.x - c.x;
    const dy = atom.y - c.y;
    const dz = atom.z - c.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 <= PEPTIDE_CN_MAX_DISTANCE_SQ && d2 >= PEPTIDE_CN_MIN_DISTANCE_SQ) return true;
  }
  return false;
}

/**
 * True N-terminal nitrogen vs chain-break / bond-gap amide nitrogen:
 * - not bonded to a cross-residue heavy neighbor in `bonds`, and
 * - no geometric C(prev)–N peptide contact (≤ 1.95 Å, e.g. missing bond edge), and
 * - no preceding polymer residue in the same chain.
 * Missing-loop chain breaks leave an internal residue without its peptide bond;
 * those keep the amide template (`N` = 1 H `'H'`, PRO = 0 H) rather than NH3+.
 */
function isTrueNTerminus(atom: AtomRecord, heavy: AtomRecord[], index: PeptideChainIndex): boolean {
  if (heavy.some((n) => n.residueKey !== atom.residueKey)) return false;
  if (hasChainPredecessor(atom, index)) return false;
  return !hasPeptideCarbonNeighbor(atom, index);
}

/** Per-atom chemical valence metadata produced by Mol*'s `ValenceModelProvider`. */
export interface AtomValenceHint {
  /** Number of implicit hydrogens to add (`ValenceModel.implicitH`). */
  implicitH: number;
  /** Formal charge assigned by Mol*'s valence model (`ValenceModel.charge`). */
  charge: number;
  /** Ideal hybridization geometry mapped from Mol*'s `AtomGeometry`. */
  idealGeometry?: 'linear' | 'trigonal' | 'tetrahedral';
}

/**
 * Layer 1 (coordination perception): geometric N/O/S donors coordinating a metal
 * atom within [1.5, 3.0] Å, respecting altloc mutual exclusivity. Independent of
 * whether `bonds` includes metal coordination edges.
 */
export function findMetalCoordinatingDonors(atoms: ReadonlyArray<AtomRecord>): ReadonlySet<string> {
  const metals = atoms.filter((a) => isMetalElem(a.elem));
  const donorKeys = new Set<string>();
  if (metals.length === 0) return donorKeys;
  const grid = buildSpatialGrid(metals, METAL_COORD_MAX_DISTANCE);
  for (const a of atoms) {
    const elem = a.elem.toUpperCase();
    if (elem !== 'N' && elem !== 'O' && elem !== 'S') continue;
    if (!isHeavy(a)) continue;
    const hits = grid.find(a.x, a.y, a.z, METAL_COORD_MAX_DISTANCE);
    for (let i = 0; i < hits.count; i++) {
      const m = metals[hits.indices[i]!];
      if (!m) continue;
      if (a.altloc && m.altloc && a.altloc !== m.altloc) continue;
      const dx = a.x - m.x;
      const dy = a.y - m.y;
      const dz = a.z - m.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 >= METAL_COORD_MIN_SQ && d2 <= METAL_COORD_MAX_SQ) {
        donorKeys.add(a.key);
        break;
      }
    }
  }
  return donorKeys;
}

/** Options for `computeHydrogens`; optional and backward compatible. */
export interface ComputeHydrogensOptions {
  /** Optional sink collecting chemical assumption / ambiguous-state warnings. */
  warnings?: string[];
}

/**
 * Compute hydrogen placements for an object's atoms (coordinates may already
 * be transformed into any frame; placements come back in the same frame).
 *
 * Uses Mol*'s formal bond orders and aromaticity flags when present on `bonds`
 * (falling back to distance-estimated bond orders otherwise). When
 * `valenceHints` from Mol*'s `ValenceModelProvider` are supplied, non-polymer
 * ligands and modified/non-standard polymer residues reuse Mol*'s chemical
 * `implicitH` and `idealGeometry` directly.
 * When `filter` is given only those heavy atoms are protonated. Metal-coordinating
 * CYS SG is assumed thiolate (0 H; formal charge not modeled, see `warnings`).
 */
export function computeHydrogens(
  atoms: ReadonlyArray<AtomRecord>,
  bonds: ReadonlyArray<AtomBond>,
  filter?: ReadonlySet<string>,
  valenceHints?: ReadonlyMap<string, AtomValenceHint>,
  options?: ComputeHydrogensOptions,
): HydrogenPlacement[] {
  const byKey = new Map(atoms.map((a) => [a.key, a]));
  const neighbors = new Map<string, { atom: AtomRecord; order?: number; aromatic?: boolean }[]>();
  for (const bond of bonds) {
    const a = byKey.get(bond.a);
    const b = byKey.get(bond.b);
    if (!a || !b) continue;
    if (!neighbors.has(a.key)) neighbors.set(a.key, []);
    if (!neighbors.has(b.key)) neighbors.set(b.key, []);
    neighbors.get(a.key)!.push({ atom: b, order: bond.order, aromatic: bond.aromatic });
    neighbors.get(b.key)!.push({ atom: a, order: bond.order, aromatic: bond.aromatic });
  }
  const residueNames = new Map<string, Set<string>>();
  for (const a of atoms) {
    if (!residueNames.has(a.residueKey)) residueNames.set(a.residueKey, new Set());
    residueNames.get(a.residueKey)!.add(a.name.toUpperCase());
  }

  // Layer 1: metal donors + per-residue ring N lookup (altloc handled per target atom).
  const coordDonorKeys = findMetalCoordinatingDonors(atoms);
  const metalAtomList = coordDonorKeys.size > 0 ? atoms.filter((a) => isMetalElem(a.elem)) : [];
  const hisRingNByResidue = new Map<string, { nd1: AtomRecord[]; ne2: AtomRecord[] }>();
  if (coordDonorKeys.size > 0) {
    for (const a of atoms) {
      if (a.resn !== 'HIS' || (a.name !== 'ND1' && a.name !== 'NE2')) continue;
      let entry = hisRingNByResidue.get(a.residueKey);
      if (!entry) {
        entry = { nd1: [], ne2: [] };
        hisRingNByResidue.set(a.residueKey, entry);
      }
      if (a.name === 'ND1') entry.nd1.push(a);
      else entry.ne2.push(a);
    }
  }
  const warnedHisResidues = new Set<string>();
  const warnedCysKeys = new Set<string>();

  // Layer 2 + 3: target H / tautomer assignment then 3D geometry placement.
  const out: HydrogenPlacement[] = [];
  let peptideIndex: PeptideChainIndex | null = null;
  for (const atom of atoms) {
    if (!isHeavy(atom)) continue;
    if (filter && !filter.has(atom.key)) continue;
    const elem = atom.elem.toUpperCase();
    if (!(elem in VALENCE)) continue; // metals / P / halogens: skip
    const all = neighbors.get(atom.key) ?? [];
    // Covalent neighbors only: metal coordination neighbors are constraints, not
    // covalent bonds, explicit H counts, bond orders, or placement directions.
    const covalentAll = all.filter((entry) => !isMetalElem(entry.atom.elem));
    const heavyEntries = covalentAll.filter((entry) => isHeavy(entry.atom));
    const heavy = heavyEntries.map((entry) => entry.atom);
    const existingH = covalentAll.length - heavy.length;
    const orders = heavyEntries.map((entry) =>
      entry.aromatic ? 1.5 : entry.order !== undefined && entry.order > 0 ? entry.order : bondOrder(atom, entry.atom),
    );

    const hint = valenceHints?.get(atom.key);
    let k = 0;
    let terminal = false;
    let usedValenceHint = false;
    const template = atom.isPolymer ? AA_TEMPLATE[atom.resn] : undefined;
    if (template && atom.name in template) {
      let valence = VALENCE[elem];
      let target = template[atom.name];
      if (atom.resn === 'HIS' && (atom.name === 'ND1' || atom.name === 'NE2') && coordDonorKeys.size > 0) {
        const ring = hisRingNByResidue.get(atom.residueKey);
        const compatible = (n: AtomRecord): boolean => !atom.altloc || !n.altloc || atom.altloc === n.altloc;
        const nd1Coord = (ring?.nd1 ?? []).some((n) => compatible(n) && coordDonorKeys.has(n.key));
        const ne2Coord = (ring?.ne2 ?? []).some((n) => compatible(n) && coordDonorKeys.has(n.key));
        if (nd1Coord && ne2Coord) {
          target = 0;
          if (!warnedHisResidues.has(atom.residueKey)) {
            warnedHisResidues.add(atom.residueKey);
            options?.warnings?.push(
              `h_add: HIS ${atom.chain}:${atom.resi} has both ND1 and NE2 metal-coordinating; left both 0 H (ambiguous microstate; microstate override is not supported yet).`,
            );
          }
        } else if (ne2Coord) {
          // NE2 coordinates Zn (HID-like): protonate ND1 (HD1), keep NE2 0 H.
          target = atom.name === 'ND1' ? 1 : 0;
        } else if (nd1Coord) {
          // ND1 coordinates metal: keep ND1 0 H and NE2 protonated (HE2).
          target = atom.name === 'ND1' ? 0 : 1;
        }
      } else if (atom.resn === 'CYS' && atom.name === 'SG' && coordDonorKeys.has(atom.key)) {
        // Thiolate coordination assumption: no S-H on coordinating SG.
        target = 0;
        if (!warnedCysKeys.has(atom.key)) {
          warnedCysKeys.add(atom.key);
          options?.warnings?.push(
            `h_add: CYS ${atom.chain}:${atom.resi} SG is metal-coordinating; treated as thiolate (0 H on SG; formal charge not modeled and microstate override is not supported yet).`,
          );
        }
      }
      if (atom.name === 'N') {
        if (!peptideIndex) peptideIndex = buildPeptideChainIndex(atoms);
        terminal = isTrueNTerminus(atom, heavy, peptideIndex);
        if (terminal) {
          valence = 4; // charged N-terminus (PRO: secondary amine)
          target = atom.resn === 'PRO' ? 2 : 3;
        }
      }
      if (atom.resn === 'LYS' && atom.name === 'NZ') valence = 4;
      k = Math.min(target, Math.max(0, valence - heavy.length));
    } else if (template) {
      // Known canonical amino acid atom intentionally unprotonated (e.g. C, O, CG of PHE/TYR/TRP/ASP/ASN/HIS).
      continue;
    } else if (atom.isSolvent && SOLVENT_RESN.has(atom.resn) && elem === 'O') {
      k = Math.max(0, 2 - heavy.length);
    } else if (hint && hint.implicitH >= 0) {
      // Mol*'s ValenceModel already accounts for existing explicit H and formal charge
      // for ligands, modified residues, and nucleic acids.
      k = Math.max(0, Math.min(4, hint.implicitH));
      usedValenceHint = true;
    } else {
      const orderSum = orders.reduce((s, o) => s + o, 0);
      k = Math.max(0, VALENCE[elem] - Math.round(orderSum));
    }
    if (!usedValenceHint) {
      k = Math.max(0, Math.min(4, k - existingH));
    }
    if (k === 0) continue;

    const geometry = (usedValenceHint && hint?.idealGeometry) || geometryOf(orders, heavy.length + k);
    const waterAngle = atom.isSolvent && heavy.length === 0;
    let dirs = hydrogenDirections(heavy.map((n) => unit(sub(pos(n), pos(atom)))), k, geometry, waterAngle);
    if (waterAngle && coordDonorKeys.size > 0) {
      // Keep isolated water H directions pointing away from nearby metal neighbors
      // (default [c, s, 0] frame is arbitrary and could point an O-H at the metal).
      // Include geometric metals from the coordination window (bonds may omit metal edges).
      const metalAtoms = metalAtomList.filter(
        (m) => m.key !== atom.key && (!atom.altloc || !m.altloc || atom.altloc === m.altloc) && dist(atom, m) <= METAL_COORD_MAX_DISTANCE,
      );
      const metalDirs = metalAtoms.map((m) => unit(sub(pos(m), pos(atom))));
      if (metalDirs.length > 0) {
        // Orient water plane so H bisector opposes the resultant metal direction.
        const sumM = metalDirs.reduce<Vec3>((acc, u) => add(acc, u), [0, 0, 0] as Vec3);
        const away = norm(sumM) < 1e-6 ? null : unit(scale(sumM, -1));
        if (away) {
          const { p } = perpendicular(away);
          const half = ((104.5 / 2) * Math.PI) / 180;
          // O-H bonds make 52.25 deg with the away-from-metal bisector (104.5 deg between them).
          const ch = Math.cos(half);
          const sh = Math.sin(half);
          dirs = [
            add(scale(away, ch), scale(p, sh)),
            add(scale(away, ch), scale(p, -sh)),
          ];
        }
      }
    }
    const length = H_LENGTH[elem];
    const used = residueNames.get(atom.residueKey)!;
    const names = hydrogenNames(atom, dirs.length, terminal, used);
    for (let i = 0; i < dirs.length; i++) {
      const p = add(pos(atom), scale(unit(dirs[i]), length));
      out.push({
        parentKey: atom.key,
        parentId: atom.id,
        parentName: atom.name,
        chain: atom.chain,
        altloc: atom.altloc,
        resSeq: atom.resSeq,
        insCode: atom.insCode,
        resn: atom.resn,
        segi: atom.segi,
        name: names[i],
        x: p[0],
        y: p[1],
        z: p[2],
        polymer: atom.isPolymer,
        solvent: atom.isSolvent,
      });
    }
  }
  return out;
}