/**
 * Analysis views over one TMol result.
 *
 * Everything here is a pure projection of numbers the provider returned:
 * per-residue energies, the sparse pair matrix, gradients, the convergence
 * trace, and a like-for-like comparison of two results. Nothing is invented —
 * a field the provider did not send yields an empty view, never a guess.
 */

import { scoreColor, symmetricRange } from './colors';
import type {
  TmolBatchEntry,
  TmolComparisonMode,
  TmolConvergence,
  TmolConvergenceRun,
  TmolJobResult,
  TmolPairMatrix,
  TmolPairMatrixEntry,
  TmolResidueRef,
  TmolResidueScore,
} from './types';

export type { TmolComparisonMode };

export interface TmolSeriesPoint {
  /** Position in the result's residue list, which is the engine's block order. */
  index: number;
  chain: string;
  resi: string;
  resn: string;
  label: string;
  value: number;
}

function residueLabel(residue: { chain: string; resi: string; resn: string }): string {
  const name = residue.resn || 'UNK';
  return residue.chain ? `${name} ${residue.chain}:${residue.resi}` : `${name} ${residue.resi}`;
}

/** Per-residue energies in block order; empty when the result carries none. */
export function energySeries(result: TmolJobResult | null | undefined): TmolSeriesPoint[] {
  if (!result) return [];
  return result.residues.map((residue, index) => ({
    index,
    chain: residue.chain,
    resi: residue.resi,
    resn: residue.resn,
    label: residueLabel(residue),
    value: residue.score,
  }));
}

/** Per-residue gradient norms in block order. */
export function gradientSeries(result: TmolJobResult | null | undefined): TmolSeriesPoint[] {
  if (!result?.gradients) return [];
  return result.gradients.map((row, index) => ({
    index,
    chain: row.chain,
    resi: row.resi,
    resn: row.resn,
    label: residueLabel(row),
    value: row.gradient,
  }));
}

export interface TmolTermPoint {
  name: string;
  value: number;
  weight: number | null;
}

/** Weighted score terms, largest magnitude first. */
export function termSeries(result: TmolJobResult | null | undefined): TmolTermPoint[] {
  if (!result) return [];
  return [...result.terms]
    .map((term) => ({ name: term.name, value: term.value, weight: term.weight }))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
}

export interface TmolPairCell extends TmolPairMatrixEntry {
  aLabel: string;
  bLabel: string;
  color: string;
}

export interface TmolPairMatrixView {
  size: number;
  threshold: number;
  kept: number;
  total: number;
  truncated: boolean;
  /** Inter-residue part of the score the kept pairs carry, and of all pairs. */
  sumKept: number;
  sumPairs: number;
  /** Intra-residue part; `sumIntra + sumPairs` is the whole-pose score. */
  sumIntra: number;
  /** Largest |value| among the kept pairs; the fixed scale of every cell colour. */
  maxAbs: number;
  cells: TmolPairCell[];
}

function residueAt(result: TmolJobResult, block: number): TmolResidueScore | null {
  return result.residues[block] ?? null;
}

/**
 * The sparse pair matrix with its cells coloured on one symmetric scale, so a
 * colour means the same magnitude in every cell and in every comparison.
 *
 * Cells are addressed by block index, and `residues` is the engine's block
 * order. A residue row the client could not read is dropped from `residues`,
 * so a matrix whose `size` no longer matches the residue list would label
 * every cell after the dropped row with the wrong residue. Such a matrix is
 * dropped rather than shown mislabelled.
 */
export function pairMatrixView(result: TmolJobResult | null | undefined): TmolPairMatrixView | null {
  const matrix: TmolPairMatrix | undefined = result?.pairMatrix;
  if (!result || !matrix) return null;
  if (matrix.size !== result.residues.length) return null;
  const maxAbs = symmetricRange(matrix.entries.map((entry) => entry.value));
  const cells = matrix.entries.map((entry) => {
    const a = residueAt(result, entry.a);
    const b = residueAt(result, entry.b);
    return {
      ...entry,
      aLabel: a ? residueLabel(a) : `block ${entry.a}`,
      bLabel: b ? residueLabel(b) : `block ${entry.b}`,
      color: scoreColor(entry.value, maxAbs),
    };
  });
  return {
    size: matrix.size,
    threshold: matrix.threshold,
    kept: matrix.kept,
    total: matrix.total,
    truncated: matrix.truncated,
    sumKept: matrix.sumKept,
    sumPairs: matrix.sumPairs,
    sumIntra: matrix.sumIntra,
    maxAbs,
    cells,
  };
}

export interface TmolConvergenceRunView {
  index: number;
  iterations: number;
  evaluations: number;
  points: [number, number][];
  start: number;
  end: number;
  /** Energy the run removed (`start - end`); negative when it got worse. */
  drop: number;
}

export interface TmolConvergenceView {
  kind: string;
  truncated: boolean;
  runs: TmolConvergenceRunView[];
  /** One fixed scale for every run: the largest |energy| any run reported. */
  maxAbs: number;
}

export function convergenceView(result: TmolJobResult | null | undefined): TmolConvergenceView | null {
  const convergence: TmolConvergence | undefined = result?.convergence;
  if (!convergence || convergence.runs.length === 0) return null;
  const runs: TmolConvergenceRunView[] = convergence.runs.map((run: TmolConvergenceRun) => {
    const first = run.points[0];
    const last = run.points[run.points.length - 1];
    return {
      index: run.index,
      iterations: run.iterations,
      evaluations: run.evaluations,
      points: run.points,
      start: first ? first[1] : 0,
      end: last ? last[1] : 0,
      drop: first && last ? first[1] - last[1] : 0,
    };
  });
  return {
    kind: convergence.kind,
    truncated: convergence.truncated,
    runs,
    maxAbs: symmetricRange(runs.flatMap((run) => run.points.map((point) => point[1]))),
  };
}

export type TmolComparisonRowKind =
  /** Same residue on both sides, so the Δ is a conformational difference. */
  | 'conformation'
  /** Same chain and number but another residue name: the sequence changed. */
  | 'sequence'
  /** Only the second result has this residue. */
  | 'added'
  /** Only the first result has this residue. */
  | 'removed';

export interface TmolComparisonRow {
  chain: string;
  resi: string;
  resn: string;
  /** Residue name on each side; they differ exactly when `kind` is `sequence`. */
  resnA: string | null;
  resnB: string | null;
  /** What the Δ of this row measures; a sequence change is never a conformation. */
  kind: TmolComparisonRowKind;
  label: string;
  a: number | null;
  b: number | null;
  /** `b - a`, or null when one side has no score for this residue. */
  delta: number | null;
  color: string;
}

/**
 * The unit of every number here. It is the score unit of the energy function
 * the provider reports, so it is comparable between two runs of that function
 * and nothing more: it is not an experimental ΔG and not a binding affinity.
 */
export const REU_CAVEAT =
  'REU is the score unit of the energy function the provider reports; it is not an experimental ΔG and not a binding affinity.';

/**
 * Scope note for verified heterogeneous `score`/`gradients` runs. Sits beside
 * `REU_CAVEAT` and states what the pose does and does not cover; it never
 * describes an energy score as an affinity or association thermodynamic quantity.
 */
export const HETEROGENEOUS_SCORE_CAVEAT =
  'REU is the score unit of the energy function the provider reports; it is not an experimental ΔG and not a binding affinity. This score sums beta2016 terms over the verified mapped pose components only (solvent waters and unsupported ligands/cofactors/modified residues are not part of the pose); it does not estimate complex association thermodynamics.';

/** One comparison of two results; see `compareResults` for what it refuses. */
export interface TmolComparison {
  /** False when the two results are not a like-for-like comparison. */
  comparable: boolean;
  /** Why they are not comparable; empty when they are. */
  reasons: string[];
  /** Differences that do not block a comparison but must be visible. */
  notes: string[];
  /**
   * What the comparison actually is. A requested `controlled` comparison that
   * cannot be guaranteed is reported as `exploratory` and refused, never as
   * `controlled`.
   */
  mode: TmolComparisonMode;
  method: { scoreFunction: string; operation: string | null; device: string | null };
  /** Rows by what their Δ measures. */
  change: { conformation: number; sequence: number; added: number; removed: number };
  /** Units caveat; always present, because a Δ in REU is not a free energy. */
  caveat: string;
  /** Fixed symmetric colour scale shared by every row and by both structures. */
  range: number;
  totalA: number | null;
  totalB: number | null;
  totalDelta: number | null;
  rows: TmolComparisonRow[];
}

export interface TmolComparisonOptions {
  /** Fix the colour scale; omit it to derive one scale from the deltas. */
  range?: number | null;
  /** `exploratory` (the default) or `controlled`; see `TmolComparisonMode`. */
  mode?: TmolComparisonMode;
}

function residueKey(residue: { chain: string; resi: string }): string {
  return `${residue.chain}|${residue.resi}`;
}

/**
 * Everything that stops two results from being a controlled comparison: the
 * operation parameters and versions must match, and the provider must have
 * verified which residues it computed under the same numbering authority.
 */
function controlledDifferences(a: TmolJobResult, b: TmolJobResult): string[] {
  const reasons: string[] = [];
  const deviceA = a.device ?? null;
  const deviceB = b.device ?? null;
  if (deviceA !== deviceB) {
    reasons.push(`Different devices: ${deviceA ?? 'unknown'} and ${deviceB ?? 'unknown'}.`);
  }
  if ((a.seed ?? null) !== (b.seed ?? null)) {
    reasons.push(`Different seeds: ${a.seed ?? 'unknown'} and ${b.seed ?? 'unknown'}.`);
  }
  if ((a.tmolVersion ?? null) !== (b.tmolVersion ?? null)) {
    reasons.push(`Different TMol versions: ${a.tmolVersion ?? 'unknown'} and ${b.tmolVersion ?? 'unknown'}.`);
  }
  if ((a.torchVersion ?? null) !== (b.torchVersion ?? null)) {
    reasons.push(`Different PyTorch versions: ${a.torchVersion ?? 'unknown'} and ${b.torchVersion ?? 'unknown'}.`);
  }
  if (!a.identity?.verified || !b.identity?.verified) {
    reasons.push(
      'The provider did not verify which residues it computed on both sides, so a residue cannot be matched with certainty.',
    );
    return reasons;
  }
  const authorityA = a.identity.authority ?? null;
  const authorityB = b.identity.authority ?? null;
  if (!authorityA || !authorityB) {
    reasons.push('The provider did not report which numbering authority it used, so chain and residue numbers cannot be compared.');
  } else if (authorityA !== authorityB) {
    reasons.push(`Different numbering authorities: ${authorityA} and ${authorityB}.`);
  }
  return reasons;
}

/** A stable textual form of a JSON value: object keys sorted, array order kept. */
function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  return JSON.stringify(value) ?? 'null';
}

/** One canonical text per value; a value that cannot be read is not a fingerprint. */
function canonicalText(value: unknown): string | null {
  try {
    return canonicalJson(value);
  } catch {
    return null;
  }
}

/**
 * The fingerprint of the whole accepted parameter set one result carries.
 * `null` means the provider reported no parameters, so nothing can be shown
 * about the settings the two runs used.
 */
function parameterFingerprint(result: TmolJobResult): string | null {
  const parameters = result.parameters;
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return null;
  return canonicalText(parameters);
}

/** Why the two runs cannot be shown to have used the same parameters. */
function parameterReasons(a: TmolJobResult, b: TmolJobResult): string[] {
  const left = parameterFingerprint(a);
  const right = parameterFingerprint(b);
  if (left === null || right === null) {
    return [
      'The provider did not report the parameters one or both runs were computed with, ' +
        'so the two runs cannot be shown to have used the same settings.',
    ];
  }
  if (left === right) return [];
  const names = new Set([...Object.keys(a.parameters ?? {}), ...Object.keys(b.parameters ?? {})]);
  const changed = [...names]
    .filter((name) => canonicalText(a.parameters?.[name]) !== canonicalText(b.parameters?.[name]))
    .sort();
  if (changed.length === 0) return ['The two runs report different parameters.'];
  const details = changed
    .map((name) => `${name} (${canonicalText(a.parameters?.[name]) ?? 'unreadable'} and ${canonicalText(b.parameters?.[name]) ?? 'unreadable'})`)
    .join(', ');
  return [`Different parameters: ${details}.`];
}

function isMissing(value: string | number | null | undefined): boolean {
  return value === null || value === undefined;
}

/** The provenance a controlled comparison needs, and how each one is worded. */
const PROVENANCE_FIELDS = [
  { label: 'device', plural: 'devices', read: (result: TmolJobResult) => result.device },
  { label: 'seed', plural: 'seeds', read: (result: TmolJobResult) => result.seed },
  { label: 'TMol version', plural: 'TMol versions', read: (result: TmolJobResult) => result.tmolVersion },
  { label: 'PyTorch version', plural: 'PyTorch versions', read: (result: TmolJobResult) => result.torchVersion },
] as const;

/**
 * The full identifier of one residue under the numbering the provider chose:
 * the authority itself, the chain and sequence number of that authority, and
 * the insertion code. `null` when the provider did not report all of it, so a
 * residue is never matched on a part of what identifies it.
 */
function fullResidueId(authority: string, residue: TmolResidueRef): { key: string; label: string } | null {
  const chain = authority === 'auth' ? residue.authChain : authority === 'label' ? residue.labelChain : null;
  const seq = authority === 'auth' ? residue.authSeq : authority === 'label' ? residue.labelSeq : null;
  if (!chain || typeof seq !== 'number' || !Number.isFinite(seq)) return null;
  if (residue.insCode === null || residue.insCode === undefined) return null;
  return { key: JSON.stringify([authority, chain, seq, residue.insCode]), label: `${chain}:${seq}${residue.insCode}` };
}

/** Why the two residue lists are not a duplicate-free bijection in block order. */
function residueBijectionReasons(a: TmolJobResult, b: TmolJobResult, authority: string): string[] {
  const sides = [
    { name: 'first', residues: a.residues },
    { name: 'second', residues: b.residues },
  ];
  const lists: { key: string; label: string }[][] = [];
  for (const side of sides) {
    const ids: { key: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const residue of side.residues) {
      const id = fullResidueId(authority, residue);
      if (!id) {
        return [
          'The provider did not report the full residue identifier (numbering authority, chain, sequence number ' +
            `and insertion code) of every residue on the ${side.name} side, so residues cannot be matched with certainty.`,
        ];
      }
      if (seen.has(id.key)) {
        return [
          `The provider reported the residue ${id.label} more than once on the ${side.name} side, ` +
            'so residues cannot be matched with certainty.',
        ];
      }
      seen.add(id.key);
      ids.push(id);
    }
    lists.push(ids);
  }
  const [left, right] = lists;
  const position = left.findIndex((id, index) => id.key !== right[index]?.key);
  if (position === -1 && left.length === right.length) return [];
  const at = position === -1 ? Math.min(left.length, right.length) : position;
  const labelA = left[at]?.label ?? 'absent';
  const labelB = right[at]?.label ?? 'absent';
  return [
    `The two results do not carry the same residues in the same order (residue ${at + 1} is ${labelA} on the ` +
      `first side and ${labelB} on the second), so no residue can be matched with certainty.`,
  ];
}

/**
 * Everything that stops two results from being a *controlled* comparison.
 *
 * A controlled comparison is a claim, so every part of it must be present and
 * equal: the provenance the provider reported (a field it did not report is
 * missing, never equal), the whole accepted parameter set, and a duplicate-free
 * correspondence of the two residue lists on the full identifier and in block
 * order. An empty list is the only way to be controlled.
 */
function controlledShortfalls(a: TmolJobResult, b: TmolJobResult): string[] {
  const reasons: string[] = [];
  for (const field of PROVENANCE_FIELDS) {
    const left = field.read(a);
    const right = field.read(b);
    if (isMissing(left) || isMissing(right)) {
      const sides =
        isMissing(left) && isMissing(right) ? 'either side' : isMissing(left) ? 'the first side' : 'the second side';
      reasons.push(
        `The provider did not report the ${field.label} on ${sides}, so the two runs cannot be shown to be like for like.`,
      );
    } else if (left !== right) {
      reasons.push(`Different ${field.plural}: ${left} and ${right}.`);
    }
  }
  if (!a.identity?.verified || !b.identity?.verified) {
    reasons.push(
      'The provider did not verify which residues it computed on both sides, so a residue cannot be matched with certainty.',
    );
  }
  const authorityA = a.identity?.authority ?? null;
  const authorityB = b.identity?.authority ?? null;
  if (!authorityA || !authorityB) {
    reasons.push('The provider did not report which numbering authority it used, so chain and residue numbers cannot be compared.');
  } else if (authorityA !== authorityB) {
    reasons.push(`Different numbering authorities: ${authorityA} and ${authorityB}.`);
  }
  reasons.push(...parameterReasons(a, b));
  if (authorityA && authorityA === authorityB) {
    reasons.push(...residueBijectionReasons(a, b, authorityA));
  }
  return reasons;
}

/**
 * Compares two results residue by residue. A comparison is refused unless both
 * sides used the same method — the same score function and the same operation —
 * and every row is coloured on one fixed scale so a colour means the same
 * magnitude on both sides. An exploratory comparison keeps a pair that differs
 * in device, seed, version, correspondence or numbering authority and reports
 * those differences as notes. A controlled one is only ever reported when
 * everything about the two runs is present and equal (see
 * `controlledShortfalls`); when it cannot be, the pair is downgraded to
 * `exploratory` and refused with every shortfall as a reason, so a pair is
 * never labelled controlled unless it is. Rows tell a sequence change apart
 * from a conformational one, and `caveat` always states what the unit is not.
 */
export function compareResults(
  a: TmolJobResult | null | undefined,
  b: TmolJobResult | null | undefined,
  options: TmolComparisonOptions = {},
): TmolComparison {
  let mode: TmolComparisonMode = options.mode ?? 'exploratory';
  const reasons: string[] = [];
  const notes: string[] = [];
  const method = {
    scoreFunction: a?.scoreFunction ?? b?.scoreFunction ?? 'beta2016',
    operation: a?.operation ?? null,
    device: a?.device ?? null,
  };
  if (!a || !b) {
    reasons.push('Two results are needed to compare.');
  } else {
    if (a.scoreFunction !== b.scoreFunction) {
      reasons.push(`Different score functions: ${a.scoreFunction} and ${b.scoreFunction}.`);
    }
    const operationA = a.operation ?? null;
    const operationB = b.operation ?? null;
    if (operationA !== operationB) {
      reasons.push(`Different operations: ${operationA ?? 'unknown'} and ${operationB ?? 'unknown'}.`);
    }
    if (mode === 'controlled') {
      const shortfalls = controlledShortfalls(a, b);
      if (shortfalls.length > 0) {
        // Nothing may be labelled controlled unless it is. The pair is
        // downgraded to the exploratory reading and refused, and every
        // shortfall says why.
        mode = 'exploratory';
        reasons.push(...shortfalls);
      }
    } else {
      // Exploratory keeps the pair and shows every difference.
      notes.push(...controlledDifferences(a, b));
    }
  }

  const rows: TmolComparisonRow[] = [];
  const seen = new Set<string>();
  // First occurrence wins, exactly like a linear search would have found it.
  const indexA = new Map<string, TmolResidueScore>();
  for (const residue of a?.residues ?? []) {
    const key = residueKey(residue);
    if (!indexA.has(key)) indexA.set(key, residue);
  }
  const indexB = new Map<string, TmolResidueScore>();
  for (const residue of b?.residues ?? []) {
    const key = residueKey(residue);
    if (!indexB.has(key)) indexB.set(key, residue);
  }
  const change = { conformation: 0, sequence: 0, added: 0, removed: 0 };
  const push = (residue: TmolResidueScore) => {
    const key = residueKey(residue);
    if (seen.has(key)) return;
    seen.add(key);
    const left = indexA.get(key) ?? null;
    const right = indexB.get(key) ?? null;
    const kind: TmolComparisonRowKind = !left
      ? 'added'
      : !right
        ? 'removed'
        : left.resn === right.resn
          ? 'conformation'
          : 'sequence';
    change[kind] += 1;
    rows.push({
      chain: residue.chain,
      resi: residue.resi,
      resn: residue.resn,
      resnA: left ? left.resn : null,
      resnB: right ? right.resn : null,
      kind,
      label: residueLabel(residue),
      a: left ? left.score : null,
      b: right ? right.score : null,
      delta: left && right ? right.score - left.score : null,
      color: '',
    });
  };
  for (const residue of a?.residues ?? []) push(residue);
  for (const residue of b?.residues ?? []) push(residue);
  if (change.sequence + change.added + change.removed > 0) {
    notes.push(
      `The two results are not the same sequence: ${change.sequence} residue${change.sequence === 1 ? '' : 's'} changed name, ` +
        `${change.added} only in the second, ${change.removed} only in the first. ` +
        'A Δ across those rows mixes a sequence change with a conformational one.',
    );
  }

  const deltas = rows.map((row) => row.delta).filter((value): value is number => value !== null);
  const range = options.range && options.range > 0 ? options.range : symmetricRange(deltas);
  for (const row of rows) {
    row.color = row.delta === null ? scoreColor(0, range) : scoreColor(row.delta, range);
  }

  const totalA = a?.totalScore ?? null;
  const totalB = b?.totalScore ?? null;
  return {
    comparable: reasons.length === 0,
    reasons,
    notes,
    mode,
    method,
    change,
    caveat: REU_CAVEAT,
    range,
    totalA,
    totalB,
    totalDelta: totalA !== null && totalB !== null ? totalB - totalA : null,
    rows,
  };
}

export interface TmolPage<T> {
  items: T[];
  /** 1-based page number, clamped into the available range. */
  page: number;
  pages: number;
  total: number;
  pageSize: number;
}

/** One page of a long list; the page number is clamped, never rejected. */
export function paginate<T>(items: readonly T[], page: number, pageSize: number): TmolPage<T> {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(pages, Math.max(1, Math.floor(page) || 1));
  const start = (current - 1) * size;
  return {
    items: items.slice(start, start + size),
    page: current,
    pages,
    total: items.length,
    pageSize: size,
  };
}

export interface TmolBatchCandidate {
  /** Identity of the structure; equal keys are the same input. */
  key: string;
  atoms: number;
}

export interface TmolBatchPlanEntry<T> {
  item: T;
  /** Positions in the caller's list this entry stands for. */
  positions: number[];
}

export interface TmolBatchPlan<T> {
  batches: TmolBatchPlanEntry<T>[][];
  /** Inputs that were dropped because an identical one was already planned. */
  duplicates: number;
  /** Inputs larger than the provider's own atom limit. */
  oversized: TmolBatchPlanEntry<T>[];
  total: number;
}

export interface TmolBatchLimits {
  /** Inputs per job the provider accepts. */
  maxBatch: number;
  /** Atoms one structure may have. */
  maxAtoms: number;
  /** Atoms one job should carry; a client policy, not a provider limit. */
  maxAtomsPerBatch?: number | null;
}

/**
 * Plans batch jobs by size: identical structures are planned once, batches are
 * filled up to the provider's input count and an atom budget, and a structure
 * over the provider's atom limit is reported instead of being submitted.
 */
export function planBatches<T extends TmolBatchCandidate>(
  items: readonly T[],
  limits: TmolBatchLimits,
): TmolBatchPlan<T> {
  const maxBatch = Math.max(1, Math.floor(limits.maxBatch) || 1);
  const maxAtoms = Math.max(1, Math.floor(limits.maxAtoms) || 1);
  const budget = limits.maxAtomsPerBatch && limits.maxAtomsPerBatch > 0
    ? Math.floor(limits.maxAtomsPerBatch)
    : null;

  const byKey = new Map<string, TmolBatchPlanEntry<T>>();
  const order: string[] = [];
  let duplicates = 0;
  items.forEach((item, position) => {
    const existing = byKey.get(item.key);
    if (existing) {
      existing.positions.push(position);
      duplicates += 1;
      return;
    }
    byKey.set(item.key, { item, positions: [position] });
    order.push(item.key);
  });

  const batches: TmolBatchPlanEntry<T>[][] = [];
  const oversized: TmolBatchPlanEntry<T>[] = [];
  let current: TmolBatchPlanEntry<T>[] = [];
  let atoms = 0;
  const flush = () => {
    if (current.length > 0) batches.push(current);
    current = [];
    atoms = 0;
  };
  for (const key of order) {
    const entry = byKey.get(key)!;
    if (entry.item.atoms > maxAtoms) {
      oversized.push(entry);
      continue;
    }
    const fits = current.length < maxBatch && (budget === null || atoms + entry.item.atoms <= budget);
    if (!fits) flush();
    current.push(entry);
    atoms += entry.item.atoms;
    if (current.length >= maxBatch) flush();
  }
  flush();
  return { batches, duplicates, oversized, total: items.length };
}

export interface TmolBatchSummary {
  operation: string;
  inputs: number;
  succeeded: number;
  failed: number;
  duplicates: number;
  rows: {
    index: number;
    ok: boolean;
    error: string | null;
    totalScore: number | null;
    inputSha256: string | null;
    device: string | null;
    computeMs: number | null;
    peakRssBytes: number | null;
  }[];
}

/** Flattens a batch result into one row per input, for the results table. */
export function batchSummary(
  batchOperation: string,
  entries: readonly TmolBatchEntry[],
  duplicates = 0,
): TmolBatchSummary {
  const rows = entries.map((entry) => ({
    index: entry.index,
    ok: entry.ok,
    error: entry.error,
    totalScore: entry.result?.totalScore ?? null,
    inputSha256: entry.result?.inputSha256 ?? null,
    device: entry.result?.device ?? null,
    computeMs: entry.result?.computeMs ?? null,
    peakRssBytes: entry.result?.peakRssBytes ?? null,
  }));
  return {
    operation: batchOperation,
    inputs: entries.length,
    succeeded: rows.filter((row) => row.ok).length,
    failed: rows.filter((row) => !row.ok).length,
    duplicates,
    rows,
  };
}

/** `1.2 MB` style size for the peak-memory readouts. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['B', 'kB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** Every derived view of one result, as one serialisable object. */
export interface TmolAnalysisView {
  energy: TmolSeriesPoint[];
  /** Fixed symmetric scale of the energy bars. */
  energyRange: number;
  gradients: TmolSeriesPoint[];
  gradientRange: number;
  terms: TmolTermPoint[];
  matrix: TmolPairMatrixView | null;
  convergence: TmolConvergenceView | null;
}

/**
 * Projects one result into every analysis view. Building these is the expensive
 * part of the panel (up to 1024 residues, their pairs and the convergence
 * trace), which is why the panel asks a worker for them.
 */
export function buildAnalysisView(result: TmolJobResult | null | undefined): TmolAnalysisView | null {
  if (!result) return null;
  const energy = energySeries(result);
  const gradients = gradientSeries(result);
  return {
    energy,
    energyRange: symmetricRange(energy.map((point) => point.value)),
    gradients,
    gradientRange: symmetricRange(gradients.map((point) => point.value)),
    terms: termSeries(result),
    matrix: pairMatrixView(result),
    convergence: convergenceView(result),
  };
}

export interface TmolAnalysisRequest {
  result: TmolJobResult | null;
  /** Second result to compare with; null when no comparison is shown. */
  other: TmolJobResult | null;
  /** Fixed colour scale of the comparison; null derives one from the deltas. */
  range: number | null;
  /** Exploratory (the default) or controlled comparison. */
  mode?: TmolComparisonMode;
}

export interface TmolAnalysisResponse {
  view: TmolAnalysisView | null;
  comparison: TmolComparison | null;
}

/**
 * What the analysis worker computes, and what the panel falls back to when no
 * worker is available. Pure: the same request always gives the same response.
 */
export function runAnalysisRequest(request: TmolAnalysisRequest): TmolAnalysisResponse {
  return {
    view: buildAnalysisView(request.result),
    comparison:
      request.result && request.other
        ? compareResults(request.result, request.other, { range: request.range, mode: request.mode })
        : null,
  };
}
