import { SubstitutionMatrices } from 'molstar/lib/mol-model/sequence/alignment/substitution-matrix.js';
import type { AtomRecord } from './atoms';
import type { DomainObject } from './state';
import {
  fitRigid,
  rmsdPairs,
  type Mat3,
  type PointPair,
  type RigidTransform,
} from './rigid';

export type FitAtomMode = 'backbone' | 'ca';
export type SuperposeMethod = 'sequence' | 'explicit';

export interface SuperposeMetadata {
  /** Cumulative transform applied to the object's coordinates. */
  transform: RigidTransform;
  algorithm: 'horn-kabsch+sequence' | 'horn-kabsch+explicit';
  algorithmVersion: '1.0.0';
  method: SuperposeMethod;
  fitAtoms: FitAtomMode;
  referenceId: string;
  referenceName: string;
  pairCount: number;
  rmsdBefore: number;
  rmsdAfter: number;
  alignedResidues: number;
  chainPair?: [string, string];
}

export interface DomainAtomPair {
  mobileKey: string;
  referenceKey: string;
}

export interface SuperposeMatchResult {
  pairs: DomainAtomPair[];
  rejected: number;
  alignedResidues: number;
  chainPair?: [string, string];
  /** All matched chain pairs when multi-chain alignment is used (e.g. dimers, antibodies). */
  chainPairs?: [string, string][];
  /** Chain pairs that scored identically to the chosen one (includes it). */
  ambiguousChainPairs?: [string, string][];
}

const BACKBONE = ['N', 'CA', 'C', 'O'];

const THREE_TO_ONE: Readonly<Record<string, string>> = {
  ALA: 'A', ARG: 'R', ASN: 'N', ASP: 'D', CYS: 'C',
  GLN: 'Q', GLU: 'E', GLY: 'G', HIS: 'H', ILE: 'I',
  LEU: 'L', LYS: 'K', MET: 'M', PHE: 'F', PRO: 'P',
  SER: 'S', THR: 'T', TRP: 'W', TYR: 'Y', VAL: 'V',
  // Common protonation/modified protein variants mapped to canonical 1-letter codes.
  MSE: 'M', HSD: 'H', HSE: 'H', HSP: 'H', HID: 'H', HIE: 'H', HIP: 'H',
  CYX: 'C', ASH: 'D', GLH: 'E', SEC: 'U', PYL: 'O',
};

const BLOSUM62 = SubstitutionMatrices.blosum62;
const GAP_OPEN = -11;
const GAP_EXTEND = -1;

function residuePairScore(resnA: string, resnB: string): number {
  const cA = THREE_TO_ONE[resnA];
  const cB = THREE_TO_ONE[resnB];
  if (cA && cB) {
    const score = BLOSUM62[cA]?.[cB];
    if (score !== undefined) return score;
  }
  return resnA === resnB ? 5 : -3;
}

interface ResidueGroup {
  chain: string;
  resi: string;
  resn: string;
  byName: Map<string, AtomRecord>;
}

function groupPolymerResidues(obj: DomainObject): Map<string, ResidueGroup[]> {
  const chains = new Map<string, ResidueGroup[]>();
  const groups = new Map<string, ResidueGroup>();
  for (const a of obj.atoms) {
    if (!a.isPolymer || a.isHydrogen) continue;
    const residueKey = `${a.chain}|${a.resi}|${a.resn}`;
    let group = groups.get(residueKey);
    if (!group) {
      group = { chain: a.chain, resi: a.resi, resn: a.resn, byName: new Map() };
      groups.set(residueKey, group);
      let list = chains.get(a.chain);
      if (!list) {
        list = [];
        chains.set(a.chain, list);
      }
      list.push(group);
    }
    const prior = group.byName.get(a.name);
    // Prefer the blank altloc (or 'A') when a residue is disordered.
    if (!prior || (prior.altloc !== '' && (a.altloc === '' || a.altloc === 'A'))) {
      group.byName.set(a.name, a);
    }
  }
  return chains;
}

interface Alignment {
  score: number;
  matches: number;
  /** Explicit aligned residue-index pairs (a[i], b[j]) with positive homology score. */
  residuePairs: { a: number; b: number }[];
}

/**
 * Semi-global Gotoh affine-gap alignment using Mol*'s `BLOSUM62` substitution
 * matrix (gap open = -11, gap extend = -1, free leading/trailing gaps).
 *
 * Free terminal gaps ensure a short fragment aligns contiguously inside a
 * longer chain without scattering across repeated residues, while BLOSUM62
 * retains conservative homologous substitutions (e.g. LEU↔ILE, ASP↔GLU, PHE↔TYR)
 * instead of discarding every non-identical residue.
 */
function alignResidueNames(a: string[], b: string[]): Alignment {
  const m = a.length;
  const n = b.length;
  const NEG_INF = -1e9;
  const M: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const U: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(NEG_INF));
  const L: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(NEG_INF));
  // 0 = from M(i-1,j-1), 1 = from U(i-1,j-1), 2 = from L(i-1,j-1) for M;
  // for U/L: 0 = opened from M, 1 = extended.
  const traceM: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const traceU: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const traceL: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const openU = M[i - 1][j] + GAP_OPEN;
      const extU = U[i - 1][j] + GAP_EXTEND;
      if (openU >= extU) {
        U[i][j] = openU;
        traceU[i][j] = 0;
      } else {
        U[i][j] = extU;
        traceU[i][j] = 1;
      }

      const openL = M[i][j - 1] + GAP_OPEN;
      const extL = L[i][j - 1] + GAP_EXTEND;
      if (openL >= extL) {
        L[i][j] = openL;
        traceL[i][j] = 0;
      } else {
        L[i][j] = extL;
        traceL[i][j] = 1;
      }

      const sub = residuePairScore(a[i - 1]!, b[j - 1]!);
      const fromM = M[i - 1][j - 1];
      const fromU = U[i - 1][j - 1];
      const fromL = L[i - 1][j - 1];
      if (fromM >= fromU && fromM >= fromL) {
        M[i][j] = fromM + sub;
        traceM[i][j] = 0;
      } else if (fromU >= fromL) {
        M[i][j] = fromU + sub;
        traceM[i][j] = 1;
      } else {
        M[i][j] = fromL + sub;
        traceM[i][j] = 2;
      }
    }
  }

  // Free trailing gaps: pick the best score along the bottom row or right column.
  let bestI = m;
  let bestJ = 0;
  let bestMat: 0 | 1 | 2 = 0;
  let bestScore = M[m][0];
  const consider = (i: number, j: number) => {
    const vals: [number, 0 | 1 | 2][] = [
      [M[i][j], 0],
      [U[i][j], 1],
      [L[i][j], 2],
    ];
    for (const [val, mat] of vals) {
      if (val > bestScore) {
        bestScore = val;
        bestI = i;
        bestJ = j;
        bestMat = mat;
      }
    }
  };
  for (let j = 1; j <= n; j++) consider(m, j);
  for (let i = 1; i < m; i++) consider(i, n);

  let i = bestI;
  let j = bestJ;
  let mat: number = bestMat;
  let matches = 0;
  const residuePairs: { a: number; b: number }[] = [];
  while (i > 0 && j > 0) {
    if (mat === 0) {
      const prevMat = traceM[i][j];
      i--;
      j--;
      const sub = residuePairScore(a[i]!, b[j]!);
      if (a[i] === b[j] || sub > 0) {
        matches++;
        residuePairs.push({ a: i, b: j });
      }
      mat = prevMat;
    } else if (mat === 1) {
      mat = traceU[i][j] === 0 ? 0 : 1;
      i--;
    } else {
      mat = traceL[i][j] === 0 ? 0 : 2;
      j--;
    }
  }
  residuePairs.reverse();
  return { score: bestScore, matches, residuePairs };
}

function fitNames(mode: FitAtomMode): string[] {
  return mode === 'ca' ? ['CA'] : BACKBONE;
}

/**
 * Resolve sequence-aligned atom pairs for two objects. Picks the chain pair
 * with the highest BLOSUM62 alignment score (tie: aligned residues, pair count,
 * then chain order); within positively scored aligned residues, pairs backbone
 * atoms (N, CA, C, O) or CA only.
 */
export function matchSequencePairs(
  mobile: DomainObject,
  reference: DomainObject,
  fitAtoms: FitAtomMode,
): SuperposeMatchResult {
  const mobileChains = groupPolymerResidues(mobile);
  const refChains = groupPolymerResidues(reference);
  const names = fitNames(fitAtoms);
  let best: {
    pairs: DomainAtomPair[];
    alignedResidues: number;
    rejected: number;
    chainPair: [string, string];
    score: number;
    matches: number;
  } | null = null;
  let tied: [string, string][] = [];

  for (const [mChain, mResidues] of mobileChains) {
    for (const [rChain, rResidues] of refChains) {
      const alignment = alignResidueNames(
        mResidues.map((r) => r.resn),
        rResidues.map((r) => r.resn),
      );
      if (alignment.matches === 0 || alignment.score <= 0) continue;
      const pairs: DomainAtomPair[] = [];
      let alignedResidues = 0;
      let rejected = 0;
      for (const residuePair of alignment.residuePairs) {
        const mr = mResidues[residuePair.a];
        const rr = rResidues[residuePair.b];
        if (!mr || !rr) continue;
        alignedResidues++;
        for (const atomName of names) {
          const ma = mr.byName.get(atomName);
          const ra = rr.byName.get(atomName);
          if (ma && ra) pairs.push({ mobileKey: ma.key, referenceKey: ra.key });
          else rejected++;
        }
      }
      if (pairs.length < 3) continue;
      const cmp = !best
        ? 1
        : alignment.score !== best.score
          ? alignment.score - best.score
          : alignment.matches !== best.matches
            ? alignment.matches - best.matches
            : pairs.length - best.pairs.length;
      if (cmp > 0) {
        best = {
          pairs,
          alignedResidues,
          rejected,
          chainPair: [mChain, rChain],
          score: alignment.score,
          matches: alignment.matches,
        };
        tied = [];
      } else if (
        cmp === 0 &&
        best &&
        (mChain !== best.chainPair[0] || rChain !== best.chainPair[1])
      ) {
        // Identical score: the first chain pair still wins deterministically,
        // but the tie is surfaced so callers can warn about the ambiguity.
        if (tied.length === 0) tied.push(best.chainPair);
        tied.push([mChain, rChain]);
      }
    }
  }
  if (!best) {
    throw new Error(
      `No matching polymer chains/residues found between ${mobile.name} and ${reference.name}; use explicit atom pairs.`,
    );
  }
  return {
    pairs: best.pairs,
    rejected: best.rejected,
    alignedResidues: best.alignedResidues,
    chainPair: best.chainPair,
    chainPairs: [best.chainPair],
    ...(tied.length > 0 ? { ambiguousChainPairs: tied } : {}),
  };
}

/**
 * Multi-chain 1-to-1 sequence pairing for dimers, antibodies, and multi-subunit
 * complexes: scores every `(mobileChain, refChain)` pair via BLOSUM62 Gotoh
 * alignment, greedily selects the highest-scoring non-overlapping chain pairs
 * (preferring identical chain IDs on ties), and pools their matched atom pairs.
 */
export function matchMultiChainSequencePairs(
  mobile: DomainObject,
  reference: DomainObject,
  fitAtoms: FitAtomMode,
): SuperposeMatchResult {
  const mobileChains = groupPolymerResidues(mobile);
  const refChains = groupPolymerResidues(reference);
  const names = fitAtoms === 'ca' ? ['CA'] : BACKBONE;

  interface ChainCandidate {
    mChain: string;
    rChain: string;
    pairs: DomainAtomPair[];
    alignedResidues: number;
    rejected: number;
    score: number;
    matches: number;
  }
  const candidates: ChainCandidate[] = [];
  for (const [mChain, mList] of mobileChains) {
    const mNames = mList.map((r) => r.resn);
    for (const [rChain, rList] of refChains) {
      const rNames = rList.map((r) => r.resn);
      const alignment = alignResidueNames(mNames, rNames);
      if (alignment.score <= 0 || alignment.residuePairs.length < 3) continue;
      const pairs: DomainAtomPair[] = [];
      let alignedResidues = 0;
      let rejected = 0;
      for (const { a, b } of alignment.residuePairs) {
        const mr = mList[a]!;
        const rr = rList[b]!;
        alignedResidues++;
        for (const atomName of names) {
          const ma = mr.byName.get(atomName);
          const ra = rr.byName.get(atomName);
          if (ma && ra) pairs.push({ mobileKey: ma.key, referenceKey: ra.key });
          else rejected++;
        }
      }
      if (pairs.length < 3) continue;
      candidates.push({
        mChain,
        rChain,
        pairs,
        alignedResidues,
        rejected,
        score: alignment.score,
        matches: alignment.matches,
      });
    }
  }
  if (candidates.length === 0) {
    throw new Error(
      `No matching polymer chains/residues found between ${mobile.name} and ${reference.name}; use explicit atom pairs.`,
    );
  }
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.matches !== a.matches) return b.matches - a.matches;
    const aSame = a.mChain === a.rChain ? 1 : 0;
    const bSame = b.mChain === b.rChain ? 1 : 0;
    if (bSame !== aSame) return bSame - aSame;
    if (b.pairs.length !== a.pairs.length) return b.pairs.length - a.pairs.length;
    return `${a.mChain}:${a.rChain}`.localeCompare(`${b.mChain}:${b.rChain}`);
  });

  const usedMobile = new Set<string>();
  const usedRef = new Set<string>();
  const allPairs: DomainAtomPair[] = [];
  const chainPairs: [string, string][] = [];
  let totalAligned = 0;
  let totalRejected = 0;

  for (const cand of candidates) {
    if (usedMobile.has(cand.mChain) || usedRef.has(cand.rChain)) continue;
    usedMobile.add(cand.mChain);
    usedRef.add(cand.rChain);
    allPairs.push(...cand.pairs);
    chainPairs.push([cand.mChain, cand.rChain]);
    totalAligned += cand.alignedResidues;
    totalRejected += cand.rejected;
  }

  return {
    pairs: allPairs,
    rejected: totalRejected,
    alignedResidues: totalAligned,
    chainPair: chainPairs[0],
    chainPairs,
  };
}

/**
 * Resolve explicit atom expressions into single-atom pairs. The caller supplies
 * resolved key arrays; this helper validates shape and rejects multi-atom or
 * missing expressions rather than guessing.
 */
export function resolveExplicitPairs(
  mobile: DomainObject,
  reference: DomainObject,
  entries: { mobileKeys: string[]; referenceKeys: string[] }[],
): { pairs: DomainAtomPair[]; rejected: number } {
  const pairs: DomainAtomPair[] = [];
  let rejected = 0;
  for (const entry of entries) {
    if (entry.mobileKeys.length !== 1 || entry.referenceKeys.length !== 1) {
      rejected++;
      continue;
    }
    const mobileKey = entry.mobileKeys[0];
    const referenceKey = entry.referenceKeys[0];
    if (!mobile.byKey.has(mobileKey) || !reference.byKey.has(referenceKey)) {
      rejected++;
      continue;
    }
    pairs.push({ mobileKey, referenceKey });
  }
  if (pairs.length < 3) {
    throw new Error(`Explicit superpose needs at least 3 valid single-atom pairs (got ${pairs.length}; rejected ${rejected}).`);
  }
  return { pairs, rejected };
}

export function fitPairsFromDomain(
  mobile: DomainObject,
  reference: DomainObject,
  pairs: DomainAtomPair[],
): { pointPairs: PointPair[]; fit: RigidTransform; rmsdBefore: number; rmsdAfter: number } {
  const pointPairs: PointPair[] = [];
  for (const pair of pairs) {
    const m = mobile.byKey.get(pair.mobileKey);
    const r = reference.byKey.get(pair.referenceKey);
    if (!m || !r) throw new Error('Superpose pair references a missing atom.');
    pointPairs.push({ mobile: [m.x, m.y, m.z], reference: [r.x, r.y, r.z] });
  }
  const rmsdBefore = rmsdPairs(pointPairs);
  const fit = fitRigid(pointPairs);
  return { pointPairs, fit: fit.transform, rmsdBefore, rmsdAfter: fit.rmsd };
}

/**
 * PyMOL-style iterative outlier rejection (default `cycles = 5, cutoff = 2.0`):
 * on each cycle, reject pairs whose post-fit residual exceeds `cutoff * rmsd`,
 * keeping at least 3 pairs so the rigid fit stays well-conditioned.
 */
export function fitPairsFromDomainIterative(
  mobile: DomainObject,
  reference: DomainObject,
  pairs: DomainAtomPair[],
  cycles = 5,
  cutoff = 2.0,
): {
  activePairs: DomainAtomPair[];
  rejectedCount: number;
  fit: RigidTransform;
  rmsdBefore: number;
  rmsdAfter: number;
} {
  let active = pairs.slice();
  const initial = fitPairsFromDomain(mobile, reference, active);
  const rmsdBefore = initial.rmsdBefore;
  let current = initial;
  const maxCycles = Math.max(0, Math.floor(cycles));
  const sigma = Number.isFinite(cutoff) && cutoff > 0 ? cutoff : 2.0;

  for (let c = 0; c < maxCycles; c++) {
    if (active.length <= 3) break;
    const threshold = current.rmsdAfter * sigma;
    if (threshold <= 1e-6) break;
    const R = current.fit.rotation;
    const t = current.fit.translation;
    const kept: DomainAtomPair[] = [];
    for (let i = 0; i < active.length; i++) {
      const p = current.pointPairs[i]!;
      const mx = p.mobile[0];
      const my = p.mobile[1];
      const mz = p.mobile[2];
      const tx = R[0] * mx + R[1] * my + R[2] * mz + t[0];
      const ty = R[3] * mx + R[4] * my + R[5] * mz + t[1];
      const tz = R[6] * mx + R[7] * my + R[8] * mz + t[2];
      const d = Math.hypot(tx - p.reference[0], ty - p.reference[1], tz - p.reference[2]);
      if (d <= threshold) kept.push(active[i]!);
    }
    if (kept.length === active.length || kept.length < 3) break;
    active = kept;
    current = fitPairsFromDomain(mobile, reference, active);
  }
  return {
    activePairs: active,
    rejectedCount: pairs.length - active.length,
    fit: current.fit,
    rmsdBefore,
    rmsdAfter: current.rmsdAfter,
  };
}

export function matrixToArray(rotation: Mat3): number[] {
  return [...rotation];
}

export function normalizeStoredTransform(value: unknown): RigidTransform | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as { rotation?: unknown; translation?: unknown };
  if (!Array.isArray(raw.rotation) || raw.rotation.length !== 9) return null;
  if (!Array.isArray(raw.translation) || raw.translation.length !== 3) return null;
  if (!raw.rotation.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  if (!raw.translation.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  return {
    rotation: raw.rotation as Mat3,
    translation: raw.translation as [number, number, number],
  };
}

export function normalizeStoredSuperpose(value: unknown): SuperposeMetadata | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<SuperposeMetadata>;
  const transform = normalizeStoredTransform(raw.transform);
  if (!transform) return null;
  if (raw.algorithm !== 'horn-kabsch+sequence' && raw.algorithm !== 'horn-kabsch+explicit') return null;
  if (raw.method !== 'sequence' && raw.method !== 'explicit') return null;
  if (raw.fitAtoms !== 'backbone' && raw.fitAtoms !== 'ca') return null;
  const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
  if (!finite(raw.pairCount) || !finite(raw.rmsdBefore) || !finite(raw.rmsdAfter) || !finite(raw.alignedResidues)) {
    return null;
  }
  return {
    transform,
    algorithm: raw.algorithm,
    algorithmVersion: '1.0.0',
    method: raw.method,
    fitAtoms: raw.fitAtoms,
    referenceId: typeof raw.referenceId === 'string' ? raw.referenceId : '',
    referenceName: typeof raw.referenceName === 'string' ? raw.referenceName : '',
    pairCount: raw.pairCount,
    rmsdBefore: raw.rmsdBefore,
    rmsdAfter: raw.rmsdAfter,
    alignedResidues: raw.alignedResidues,
    chainPair: Array.isArray(raw.chainPair) && raw.chainPair.length === 2 ? [String(raw.chainPair[0]), String(raw.chainPair[1])] : undefined,
  };
}
