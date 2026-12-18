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
  /** Chain pairs that scored identically to the chosen one (includes it). */
  ambiguousChainPairs?: [string, string][];
}

const BACKBONE = ['N', 'CA', 'C', 'O'];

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
  matches: number;
  /** Explicit aligned residue-index pairs (a[i], b[j]); gap-free indexing is not assumed. */
  residuePairs: { a: number; b: number }[];
}

/**
 * Semi-global Needleman-Wunsch on residue names: match=2, mismatch=-1, gap=-2,
 * with free leading/trailing gaps so a fragment aligns to the matching substring
 * of a longer chain. A strictly global alignment with uniform gap cost can
 * scatter a short fragment across repeated residue names (e.g. a 10-residue
 * ubiquitin fragment matched to VAL26/LYS48/GLY76) while keeping the same
 * number of matches, which produces a meaningless rigid fit.
 */
function alignResidueNames(a: string[], b: string[]): Alignment {
  const m = a.length;
  const n = b.length;
  const score: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  const trace: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 1; i <= m; i++) trace[i][0] = 1;
  for (let j = 1; j <= n; j++) trace[0][j] = 2;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const diag = score[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 2 : -1);
      const up = score[i - 1][j] - 2;
      const left = score[i][j - 1] - 2;
      // Deterministic tie-break: diagonal > up > left.
      if (diag >= up && diag >= left) {
        score[i][j] = diag;
        trace[i][j] = 0;
      } else if (up >= left) {
        score[i][j] = up;
        trace[i][j] = 1;
      } else {
        score[i][j] = left;
        trace[i][j] = 2;
      }
    }
  }
  // The alignment ends at the end of either sequence; trailing gaps are free.
  let bestI = m;
  let bestJ = 0;
  let bestScore = score[m][0];
  for (let j = 1; j <= n; j++) {
    if (score[m][j] > bestScore) {
      bestScore = score[m][j];
      bestI = m;
      bestJ = j;
    }
  }
  for (let i = 1; i < m; i++) {
    if (score[i][n] > bestScore) {
      bestScore = score[i][n];
      bestI = i;
      bestJ = n;
    }
  }
  let i = bestI;
  let j = bestJ;
  let matches = 0;
  const residuePairs: { a: number; b: number }[] = [];
  while (i > 0 && j > 0) {
    const dir = trace[i][j];
    if (dir === 0) {
      i--;
      j--;
      if (a[i] === b[j]) {
        matches++;
        residuePairs.push({ a: i, b: j });
      }
    } else if (dir === 1) {
      i--;
    } else {
      j--;
    }
  }
  residuePairs.reverse();
  return { matches, residuePairs };
}

function fitNames(mode: FitAtomMode): string[] {
  return mode === 'ca' ? ['CA'] : BACKBONE;
}

/**
 * Resolve sequence-aligned atom pairs for two objects. Picks the chain pair
 * with the most residue-name matches (tie: highest score, then chain order);
 * within aligned residues, pairs backbone atoms (N, CA, C, O) or CA only.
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
    key: string;
  } | null = null;
  let tied: [string, string][] = [];

  for (const [mChain, mResidues] of mobileChains) {
    for (const [rChain, rResidues] of refChains) {
      const alignment = alignResidueNames(
        mResidues.map((r) => r.resn),
        rResidues.map((r) => r.resn),
      );
      if (alignment.matches === 0) continue;
      const pairs: DomainAtomPair[] = [];
      let alignedResidues = 0;
      let rejected = 0;
      for (const residuePair of alignment.residuePairs) {
        const mr = mResidues[residuePair.a];
        const rr = rResidues[residuePair.b];
        if (!mr || !rr || mr.resn !== rr.resn) continue;
        alignedResidues++;
        for (const atomName of names) {
          const ma = mr.byName.get(atomName);
          const ra = rr.byName.get(atomName);
          if (ma && ra) pairs.push({ mobileKey: ma.key, referenceKey: ra.key });
          else rejected++;
        }
      }
      if (pairs.length < 3) continue;
      const key = `${String(alignment.matches).padStart(6, '0')}:${String(alignedResidues).padStart(6, '0')}`;
      if (
        !best ||
        key > best.key ||
        (key === best.key && pairs.length > best.pairs.length)
      ) {
        best = { pairs, alignedResidues, rejected, chainPair: [mChain, rChain], key };
        tied = [];
      } else if (
        key === best.key &&
        pairs.length === best.pairs.length &&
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
    ...(tied.length > 0 ? { ambiguousChainPairs: tied } : {}),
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
