/**
 * Template + valence hydrogen coordinate placement (`h_add` Layer 3).
 *
 * Default side-chain protonation for non-titratable atoms and backbone follows
 * standard amino-acid pH 7 templates (charged LYS/ARG/N-terminus, carboxylate
 * ASP/GLU, water gets two hydrogens). Ligands, modified polymers and nucleic
 * acids fall back to Mol*'s ValenceModel (`valenceHints`) or distance bond-order
 * valence rules.
 *
 * These defaults and the metal-coordination heuristic are chemical heuristics —
 * NOT a pKa solver and NOT a guarantee of the biologically dominant microstate.
 *
 * Three conceptual layers:
 *  1. Coordination perception: `perceiveCoordination` (`src/tools/protonation.ts`)
 *     combines typed `metal-coordination` bonds with geometric N/O/S donors in
 *     [1.5, 3.0] Å. Metal neighbors are always excluded from covalent `heavy`/
 *     `existingH`/`orders`/`dirs` so coordination contacts are constraints,
 *     never mistaken for covalent bonds.
 *  2. Microstate assignment: `assignProtonationStates` (`src/tools/protonation.ts`)
 *     decides per-residue state, per-atom target H counts and formal charge
 *     expectations from user overrides, external suggestions, metal coordination
 *     (`coordinationPolicy: 'auto'` default: His avoiding coordinating N, Cys SG
 *     thiolate 0 H assumption) or default templates.
 *  3. 3D placement (this file): pure geometry — consumes target H counts and
 *     effective valences from Layer 2 decisions and computes positions with
 *     standard bond lengths and `hydrogenDirections` (water 104.5° away from
 *     nearby metals). Placement itself never re-decides microstates.
 *
 * Pure `computeHydrogens` is additive on the atoms passed in; `hAddHandler`
 * rebuilds overridden residues' H in the stored source so state switches never
 * leave stale hydrogens behind.
 */
import type { AtomBond, AtomRecord } from '../domain/atoms';
import { SOLVENT_RESN } from '../domain/atoms';
import type { Vec3 } from '../domain/rigid';
import { buildSpatialGrid, type SpatialGrid } from '../domain/spatialGrid';
import {
  assignProtonationStates,
  isMetalElem,
  METAL_COORD_MAX_DISTANCE,
  perceiveCoordination,
  type ProtonationOptions,
} from './protonation';

export { findMetalCoordinatingDonors } from './protonation';
export type { ProtonationOptions } from './protonation';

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
 * N-terminal backbone amine assignment policy:
 * - `'auto'` (default): legacy `isTrueNTerminus` baseline; flags non-1 sequence-start
 *   terminal assignments as ambiguous in `nTerminusReport` and `warnings`.
 * - `'force-terminal'`: forces terminal amine only at local peptide-free boundaries
 *   (`localBoundaryCandidate`: no cross-residue covalent heavy neighbor and no
 *   geometric peptide C neighbor); warns when overriding a chain-break predecessor.
 * - `'non-terminal'`: forces non-terminal amide state (`template['N']`: 1 H `'H'`
 *   for standard amino acids, 0 H for PRO) on all backbone N.
 */
export type NTerminusPolicy = 'auto' | 'force-terminal' | 'non-terminal';

/** JSON-serializable per-backbone-N record of the N-terminal assignment decision. */
export interface NTerminusDecision {
  residueKey: string;
  chain: string;
  resi: string;
  resSeq: number;
  insCode: string;
  resn: string;
  policy: NTerminusPolicy;
  /** Effective terminal flag applied to valence/hydrogen naming. */
  terminal: boolean;
  /** Unmodified `isTrueNTerminus(...)` baseline (what `'auto'` applies). */
  baselineTerminal: boolean;
  /** No cross-residue heavy bond neighbor AND no geometric peptide C neighbor (ignores chain predecessors). */
  localBoundaryCandidate: boolean;
  hasChainPredecessor: boolean;
  /** True only in `'auto'` when `baselineTerminal` is true at a non-1 sequence position. */
  ambiguous: boolean;
  /** Short English explanation of the applied assumption / evidence. */
  assumption: string;
  /** Present only when `labelSeqId` is defined on the atom (mmCIF polymer). */
  labelSeqId?: number;
}

/** Options for `computeHydrogens`; optional and backward compatible. */
export interface ComputeHydrogensOptions {
  /** Optional sink collecting chemical assumption / conflict / ambiguity warnings. */
  warnings?: string[];
  /** Optional microstate overrides / coordination policy / external suggestions / report collector. */
  protonation?: ProtonationOptions;
  /**
   * N-terminal policy (default `'auto'`). Invalid runtime strings throw an Error.
   * When omitted, `computeHydrogens` emits no N-terminal warnings into `warnings`
   * (preserving legacy pure-call warning sets); when supplied explicitly — as the
   * `h_add` handler always does — N-terminal ambiguity/override warnings are pushed
   * to `warnings` (and to `nTerminusWarnings` when provided).
   */
  nTerminus?: NTerminusPolicy;
  /** Optional dedicated sink for N-terminal policy warnings (independent of `nTerminus` being set). */
  nTerminusWarnings?: string[];
  /** Optional collector receiving one `NTerminusDecision` per in-scope polymer backbone N. */
  nTerminusReport?: NTerminusDecision[];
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
 * When `filter` is given only those heavy atoms are protonated. Without
 * `options.protonation`, default output is identical to the PR #21 coordination-aware
 * pH-7 template behavior (except metal-coordination formal-charge expectations
 * recorded in the optional report). Pass `options.protonation.overrides` to place
 * explicit microstates (e.g. HID/HIE/HIP, protonated Asp/Glu, thiolate Cys, neutral
 * Lys); note pure placement only adds missing H and does not remove pre-existing H.
 *
 * Precedence: explicit user microstate/per-atom targets from Layer 2 > `nTerminus`
 * policy > default template/`isTrueNTerminus` baseline. Layer 2 microstates target
 * side-chain titratable atoms only (never backbone `N`), so `nTerminus` governs
 * backbone N naming/valence in practice. N-terminal reports and warnings are
 * emitted inside the N branch before the `k === 0` early return so re-running
 * `h_add` on already-protonated N and PRO under `'non-terminal'` still report.
 */
export function computeHydrogens(
  atoms: ReadonlyArray<AtomRecord>,
  bonds: ReadonlyArray<AtomBond>,
  filter?: ReadonlySet<string>,
  valenceHints?: ReadonlyMap<string, AtomValenceHint>,
  options?: ComputeHydrogensOptions,
): HydrogenPlacement[] {
  const nTermPolicy: NTerminusPolicy = options?.nTerminus ?? 'auto';
  if (nTermPolicy !== 'auto' && nTermPolicy !== 'force-terminal' && nTermPolicy !== 'non-terminal') {
    throw new Error(
      `h_add: invalid n_terminus policy '${String(nTermPolicy)}' (expected auto, force-terminal, or non-terminal).`,
    );
  }
  const emittedNTermWarnings = new Set<string>();
  const byKey = new Map(atoms.map((a) => [a.key, a]));
  const neighbors = new Map<string, { atom: AtomRecord; order?: number; aromatic?: boolean; kind?: string }[]>();
  for (const bond of bonds) {
    const a = byKey.get(bond.a);
    const b = byKey.get(bond.b);
    if (!a || !b) continue;
    const kind = (bond as AtomBond & { kind?: string }).kind;
    const entryKind = kind ? { kind } : {};
    if (!neighbors.has(a.key)) neighbors.set(a.key, []);
    if (!neighbors.has(b.key)) neighbors.set(b.key, []);
    neighbors.get(a.key)!.push({ atom: b, order: bond.order, aromatic: bond.aromatic, ...entryKind });
    neighbors.get(b.key)!.push({ atom: a, order: bond.order, aromatic: bond.aromatic, ...entryKind });
  }
  const residueNames = new Map<string, Set<string>>();
  for (const a of atoms) {
    if (!residueNames.has(a.residueKey)) residueNames.set(a.residueKey, new Set());
    residueNames.get(a.residueKey)!.add(a.name.toUpperCase());
  }

  // Layer 1: metal-coordination sites (typed edges + geometric donors).
  const coordSites = perceiveCoordination(atoms, bonds);
  const coordDonorKeys = new Set(coordSites.map((s) => s.donorKey));
  const metalAtomList = coordDonorKeys.size > 0 ? atoms.filter((a) => isMetalElem(a.elem)) : [];

  // Layer 2: pure microstate / tautomer / target-H assignment (records report & warnings).
  const protonationDecisions = assignProtonationStates(atoms, bonds, {
    ...options?.protonation,
    filter: filter ?? options?.protonation?.filter,
    warnings: options?.warnings ?? options?.protonation?.warnings,
  });
  const decisionByResidue = new Map<string, (typeof protonationDecisions)[number]>();
  for (const d of protonationDecisions) decisionByResidue.set(d.residueKey, d);

  const out: HydrogenPlacement[] = [];
  let peptideIndex: PeptideChainIndex | null = null;
  for (const atom of atoms) {
    if (!isHeavy(atom)) continue;
    if (filter && !filter.has(atom.key)) continue;
    const elem = atom.elem.toUpperCase();
    if (!(elem in VALENCE)) continue; // metals / P / halogens: skip
    const all = neighbors.get(atom.key) ?? [];
    // Covalent neighbors only: metal coordination contacts (typed kind or metal
    // neighbor) are constraints, never covalent H counts, bond orders, or directions.
    const covalentAll = all.filter((entry) => entry.kind !== 'metal-coordination' && !isMetalElem(entry.atom.elem));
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
    const decision = atom.isPolymer ? decisionByResidue.get(atom.residueKey) : undefined;
    if (decision && atom.name in decision.perAtomTargets) {
      // Layer 2 decision target takes precedence over static AA_TEMPLATE membership
      // (so protonated ASP OD2 / GLU OE2 and HID ND1 are placed, never skipped).
      const valence = decision.perAtomValences[atom.name] ?? VALENCE[elem];
      const target = decision.perAtomTargets[atom.name]!;
      k = Math.min(target, Math.max(0, valence - heavy.length));
    } else if (template && atom.name in template) {
      let valence = VALENCE[elem];
      let target = template[atom.name]!;
      if (atom.name === 'N') {
        if (!peptideIndex) peptideIndex = buildPeptideChainIndex(atoms);
        const hasPred = hasChainPredecessor(atom, peptideIndex);
        const localBoundaryCandidate =
          !heavy.some((n) => n.residueKey !== atom.residueKey) &&
          !hasPeptideCarbonNeighbor(atom, peptideIndex);
        const baselineTerminal = isTrueNTerminus(atom, heavy, peptideIndex);
        // Prefer official mmCIF label_seq_id (avoids auth_seq_id offset false positives);
        // fall back to resSeq (auth_seq_id) for PDB where labelSeqId is undefined.
        const isSeqStart = atom.labelSeqId !== undefined ? atom.labelSeqId === 1 : atom.resSeq === 1;
        const seqPosLabel =
          atom.labelSeqId !== undefined
            ? `label_seq_id=${atom.labelSeqId}`
            : `resSeq=${atom.resSeq}`;

        let ambiguous = false;
        let assumption = '';
        let nWarn: string | null = null;

        if (nTermPolicy === 'auto') {
          terminal = baselineTerminal;
          ambiguous = terminal && !isSeqStart;
          if (ambiguous) {
            assumption = `Assumed terminal amine: first residue present in chain ${atom.chain} without a peptide predecessor, but sequence position is ${seqPosLabel} (not 1) and could be an internal fragment cut.`;
            nWarn = `h_add: ambiguous N-terminal assignment at chain ${atom.chain} residue ${atom.resi} (${atom.resn}) N: assumed N-terminal because it is the first residue present in this chain, but sequence position is ${seqPosLabel} (not 1) and it could be an internal fragment cut or a biological terminus with non-1 numbering. Use n_terminus=non-terminal to treat it as an internal amide.`;
          } else if (terminal) {
            assumption = `True N-terminus evidence: first residue present in chain ${atom.chain} at sequence start (${seqPosLabel}) with no peptide predecessor.`;
          } else if (hasPred) {
            assumption =
              'chain has preceding residues but peptide C-N link is absent; treated as internal amide at chain break (not terminal)';
          } else {
            assumption = 'Peptide C-N linkage present; treated as internal amide (not terminal).';
          }
        } else if (nTermPolicy === 'force-terminal') {
          terminal = localBoundaryCandidate;
          if (localBoundaryCandidate && hasPred) {
            assumption =
              'force-terminal policy: forced terminal amine at local boundary despite earlier chain residues (overrides chain-break protection).';
            nWarn = `h_add: n_terminus=force-terminal overrides chain-break protection at chain ${atom.chain} residue ${atom.resi} (${atom.resn}) N: earlier residues exist in chain but peptide C-N link is absent; assigned terminal amine hydrogens.`;
          } else if (localBoundaryCandidate) {
            assumption = 'force-terminal policy: forced terminal amine at local peptide-free N boundary.';
          } else {
            assumption =
              'force-terminal policy: cross-residue heavy neighbor or peptide C neighbor present, kept internal amide.';
          }
        } else {
          terminal = false;
          assumption = 'non-terminal policy: forced amide/non-terminal N regardless of chain position.';
        }

        // Report & warnings must precede `k === 0` early return (PRO non-terminal = 0 H,
        // repeat h_add existingH saturates k to 0) so decisions stay visible.
        if (options?.nTerminusReport) {
          options.nTerminusReport.push({
            residueKey: atom.residueKey,
            chain: atom.chain,
            resi: atom.resi,
            resSeq: atom.resSeq,
            insCode: atom.insCode || '',
            resn: atom.resn,
            policy: nTermPolicy,
            terminal,
            baselineTerminal,
            localBoundaryCandidate,
            hasChainPredecessor: hasPred,
            ambiguous,
            assumption,
            ...(atom.labelSeqId !== undefined ? { labelSeqId: atom.labelSeqId } : {}),
          });
        }
        if (nWarn) {
          const warnKey = `${atom.residueKey}|${nTermPolicy === 'auto' ? 'ambiguous' : 'force-override'}`;
          if (!emittedNTermWarnings.has(warnKey)) {
            emittedNTermWarnings.add(warnKey);
            if (options?.nTerminus !== undefined) options.warnings?.push(nWarn);
            options?.nTerminusWarnings?.push(nWarn);
          }
        }
        if (decision) {
          // Surface N-terminal policy on the titratable residue's metadata bag too
          // (shared object references already pushed into options.protonation.protonationReport).
          decision.metadata = {
            ...decision.metadata,
            nTerminusPolicy: nTermPolicy,
            nTerminusTerminal: terminal,
            nTerminusAmbiguous: ambiguous,
          };
        }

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
/**
 * Read-only inspection of N-terminal assignments without placing hydrogens:
 * reuses `computeHydrogens` with a policy report/warning sink and discards placements.
 */
export function inspectNTerminalAssignments(
  atoms: ReadonlyArray<AtomRecord>,
  bonds: ReadonlyArray<AtomBond>,
  filter?: ReadonlySet<string>,
  policy: NTerminusPolicy = 'auto',
): { decisions: NTerminusDecision[]; warnings: string[] } {
  const decisions: NTerminusDecision[] = [];
  const warnings: string[] = [];
  computeHydrogens(atoms, bonds, filter, undefined, {
    nTerminus: policy,
    nTerminusReport: decisions,
    warnings,
  });
  return { decisions, warnings };
}
