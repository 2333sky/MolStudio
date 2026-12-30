import {
  addKeys,
  cloneSelection,
  isCovalentBond,
  selectionSize,
  type AtomRecord,
  type AtomSelection,
} from '../../domain/atoms';
import {
  addResult,
  findObject,
  makeOverlay,
  makeResult,
  makeRowAtomEnd,
  nextId,
  type DomainObject,
  type MeasurementAtomRef,
  type ResultInputSelection,
  type ResultRowIdentity,
} from '../../domain/state';
import type { MeasurementKind, ResultColumn } from '../../domain/types';
import { buildSpatialGrid } from '../../domain/spatialGrid';
import { computeMeasurement, formatMeasurementValue } from '../../tools/geometry';
import { analyzeInteractions } from '../../tools/interactions';
import { analyzePocket, type PocketScope } from '../../tools/pocket';
import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText, formatAtomRef, parseFiniteNumber } from '../helpers';

interface FlatAtom {
  objectId: string;
  obj: DomainObject;
  atom: AtomRecord;
}

function flattenSelection(ctx: CommandContext, sel: AtomSelection): FlatAtom[] {
  const out: FlatAtom[] = [];
  for (const obj of ctx.state.objects) {
    const keys = sel.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) out.push({ objectId: obj.id, obj, atom });
    }
  }
  return out;
}

export function buildAdjacency(obj: DomainObject): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const bond of obj.bonds) {
    // Donor-H...acceptor angle geometry uses covalent neighbors only, never metal coordination.
    if (!isCovalentBond(bond)) continue;
    let a = adj.get(bond.a);
    if (!a) { a = []; adj.set(bond.a, a); }
    a.push(bond.b);
    let b = adj.get(bond.b);
    if (!b) { b = []; adj.set(bond.b, b); }
    b.push(bond.a);
  }
  return adj;
}

/** Angle (degrees) at `vertex` between the rays to `a` and `b`. */
function angleAt(a: AtomRecord, vertex: AtomRecord, b: AtomRecord): number {
  const v1x = a.x - vertex.x, v1y = a.y - vertex.y, v1z = a.z - vertex.z;
  const v2x = b.x - vertex.x, v2y = b.y - vertex.y, v2z = b.z - vertex.z;
  const n1 = Math.hypot(v1x, v1y, v1z);
  const n2 = Math.hypot(v2x, v2y, v2z);
  if (n1 === 0 || n2 === 0) return NaN;
  const cos = (v1x * v2x + v1y * v2y + v1z * v2z) / (n1 * n2);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

/**
 * How an angle was obtained:
 * - `explicit-hydrogen`: real D–H···A angle with vertex at the best-aligned bonded H
 * - `halogen-sigma-hole`: C–X···A angle with vertex at the halogen atom X
 * - `heavy-atom-surrogate`: fallback angle at the partner/ligand heavy atom when no explicit H is present
 */
type AngleMethod = 'explicit-hydrogen' | 'halogen-sigma-hole' | 'heavy-atom-surrogate';

const HALOGEN_ELEMENTS = new Set(['F', 'CL', 'BR', 'I', 'AT']);

/**
 * Contact angle (degrees) for a hydrogen/halogen bond, with the method that
 * produced it:
 * - Hydrogen Bond: evaluates every bonded hydrogen on both ends (handles
 *   multi-H donors like LYS NZ / ARG NH* / water and dual-H pairs like
 *   Ser-OH···ligand-NH) and picks the H giving the largest D–H···A angle.
 *   Falls back to heavy neighbors (`heavy-atom-surrogate`) when no H is present.
 * - Halogen Bond: computes the σ-hole angle C–X···A around the halogen atom X
 *   using its bonded heavy neighbor(s), never an unrelated acceptor O–H···X.
 */
function contactAngle(
  category: string,
  ligandAtom: AtomRecord,
  partnerAtom: AtomRecord,
  ligandObj: DomainObject,
  partnerObj: DomainObject,
  adjacency: Map<string, Map<string, string[]>>,
): { value: number; method: AngleMethod } | null {
  if (category !== 'Hydrogen Bond' && category !== 'Halogen Bond') return null;
  const ligAdj = adjacency.get(ligandObj.id);
  const parAdj = adjacency.get(partnerObj.id);

  if (category === 'Halogen Bond') {
    const ligandIsHalogen = HALOGEN_ELEMENTS.has(ligandAtom.elem.toUpperCase());
    const partnerIsHalogen = HALOGEN_ELEMENTS.has(partnerAtom.elem.toUpperCase());
    const evaluateHeavy = (
      vertexObj: DomainObject,
      vertexAdj: Map<string, string[]> | undefined,
      vertexAtom: AtomRecord,
      otherAtom: AtomRecord,
    ): number | undefined => {
      let best: number | undefined;
      for (const nk of vertexAdj?.get(vertexAtom.key) ?? []) {
        const n = vertexObj.byKey.get(nk);
        if (!n || n.isHydrogen) continue;
        const ang = angleAt(n, vertexAtom, otherAtom);
        if (Number.isFinite(ang) && (best === undefined || ang > best)) best = ang;
      }
      return best;
    };
    if (ligandIsHalogen) {
      const ang = evaluateHeavy(ligandObj, ligAdj, ligandAtom, partnerAtom);
      if (ang !== undefined) return { value: ang, method: 'halogen-sigma-hole' };
    }
    if (partnerIsHalogen) {
      const ang = evaluateHeavy(partnerObj, parAdj, partnerAtom, ligandAtom);
      if (ang !== undefined) return { value: ang, method: 'halogen-sigma-hole' };
    }
    const fallback =
      evaluateHeavy(partnerObj, parAdj, partnerAtom, ligandAtom) ??
      evaluateHeavy(ligandObj, ligAdj, ligandAtom, partnerAtom);
    return fallback === undefined ? null : { value: fallback, method: 'heavy-atom-surrogate' };
  }

  let bestHAngle: number | undefined;
  for (const nk of parAdj?.get(partnerAtom.key) ?? []) {
    const h = partnerObj.byKey.get(nk);
    if (!h?.isHydrogen) continue;
    const ang = angleAt(partnerAtom, h, ligandAtom);
    if (Number.isFinite(ang) && (bestHAngle === undefined || ang > bestHAngle)) bestHAngle = ang;
  }
  for (const nk of ligAdj?.get(ligandAtom.key) ?? []) {
    const h = ligandObj.byKey.get(nk);
    if (!h?.isHydrogen) continue;
    const ang = angleAt(ligandAtom, h, partnerAtom);
    if (Number.isFinite(ang) && (bestHAngle === undefined || ang > bestHAngle)) bestHAngle = ang;
  }
  if (bestHAngle !== undefined) return { value: bestHAngle, method: 'explicit-hydrogen' };

  let bestSurrogate: number | undefined;
  for (const nk of parAdj?.get(partnerAtom.key) ?? []) {
    const n = partnerObj.byKey.get(nk);
    if (!n || n.isHydrogen) continue;
    const ang = angleAt(n, partnerAtom, ligandAtom);
    if (Number.isFinite(ang) && (bestSurrogate === undefined || ang > bestSurrogate)) bestSurrogate = ang;
  }
  if (bestSurrogate === undefined) {
    for (const nk of ligAdj?.get(ligandAtom.key) ?? []) {
      const n = ligandObj.byKey.get(nk);
      if (!n || n.isHydrogen) continue;
      const ang = angleAt(n, ligandAtom, partnerAtom);
      if (Number.isFinite(ang) && (bestSurrogate === undefined || ang > bestSurrogate)) bestSurrogate = ang;
    }
  }
  return bestSurrogate === undefined ? null : { value: bestSurrogate, method: 'heavy-atom-surrogate' };
}

function requireAtoms(
  ctx: CommandContext,
  expr: string,
  command: string,
  label = 'selection',
): FlatAtom[] {
  const sel = ctx.resolveSelection(expr);
  const atoms = flattenSelection(ctx, sel);
  if (atoms.length === 0) {
    throw new Error(`${command}: ${label} '${expr}' matched no atoms.`);
  }
  return atoms;
}

function requireSingleAtom(
  ctx: CommandContext,
  expr: string,
  command: string,
  ordinal: string,
): FlatAtom {
  const atoms = requireAtoms(ctx, expr, command);
  if (atoms.length !== 1) {
    throw new Error(
      `${command}: ${ordinal} selection '${expr}' matched ${atoms.length} atoms; expected exactly one atom.`,
    );
  }
  return atoms[0];
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function atomRef(a: FlatAtom): MeasurementAtomRef {
  return {
    objectId: a.objectId,
    key: a.atom.key,
    chain: a.atom.chain,
    resi: a.atom.resi,
    resn: a.atom.resn,
    name: a.atom.name,
  };
}

function distanceBetweenAtoms(a: FlatAtom, b: FlatAtom): number {
  const dx = a.atom.x - b.atom.x;
  const dy = a.atom.y - b.atom.y;
  const dz = a.atom.z - b.atom.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Closest pair between two atom sets via Mol*'s `GridLookup3D` over `right`.
 * Avoids the O(n×m) brute force for large selections while returning the exact
 * same pair (ties keep the first pair in left-then-right iteration order).
 */
export function closestPairBetween(
  left: FlatAtom[],
  right: FlatAtom[],
): { pair: [FlatAtom, FlatAtom]; dist: number } | null {
  if (left.length === 0 || right.length === 0) return null;
  const grid = buildSpatialGrid(
    right.map((b) => b.atom),
    4,
  );
  let best = Infinity;
  let bestPair: [FlatAtom, FlatAtom] | null = null;
  for (const a of left) {
    // Query up to 2 nearest points in case the closest atom in `right` is `a` itself.
    const near = grid.nearest(a.atom.x, a.atom.y, a.atom.z, Math.min(2, right.length));
    let candidateDist = Infinity;
    let candidateIdx = -1;
    let allSelf = near.count > 0;
    for (let k = 0; k < near.count; k++) {
      const idx = near.indices[k]!;
      const b = right[idx]!;
      if (a.objectId === b.objectId && a.atom.key === b.atom.key) continue;
      allSelf = false;
      const d = Math.sqrt(near.squaredDistances[k]!);
      if (d < candidateDist || (d === candidateDist && (candidateIdx < 0 || idx < candidateIdx))) {
        candidateDist = d;
        candidateIdx = idx;
      }
    }
    if (allSelf) {
      for (const b of right) {
        if (a.objectId === b.objectId && a.atom.key === b.atom.key) continue;
        const d = distanceBetweenAtoms(a, b);
        if (d < best) {
          best = d;
          bestPair = [a, b];
        }
      }
      continue;
    }
    if (candidateIdx < 0 || candidateDist >= best) continue;
    // Break exact distance ties in favor of the earliest index in `right`.
    const tied = grid.find(a.atom.x, a.atom.y, a.atom.z, candidateDist + 1e-12);
    for (let k = 0; k < tied.count; k++) {
      const idx = tied.indices[k]!;
      const b = right[idx]!;
      if (a.objectId === b.objectId && a.atom.key === b.atom.key) continue;
      const d = distanceBetweenAtoms(a, b);
      if (d < candidateDist || (d === candidateDist && idx < candidateIdx)) {
        candidateDist = d;
        candidateIdx = idx;
      }
    }
    if (candidateDist < best) {
      best = candidateDist;
      bestPair = [a, right[candidateIdx]!];
    }
  }
  return bestPair ? { pair: bestPair, dist: best } : null;
}

function validateMeasurementName(raw: string, command: string): string {
  const name = raw.trim();
  if (!name) throw new Error(`${command}: measurement name must not be empty.`);
  if (/^[,()[\]]+$/.test(name)) throw new Error(`${command}: invalid measurement name '${raw}'.`);
  return name;
}

interface MeasurementJob {
  kind: MeasurementKind;
  command: string;
  autoNamePrefix: string;
  name?: string;
  selections: string[];
  usage: string;
}

function runMeasurement(ctx: CommandContext, job: MeasurementJob): CommandRunResult {
  const state = ctx.state;
  const expectedArgCount = job.kind === 'distance' ? 2 : job.kind === 'angle' ? 3 : 4;
  if (job.selections.length !== expectedArgCount) throw new Error(`Usage: ${job.usage}`);
  const warnings: string[] = [];
  let chosen: FlatAtom[];
  if (job.kind === 'distance') {
    const left = requireAtoms(ctx, job.selections[0], job.command, 'first selection');
    const right = requireAtoms(ctx, job.selections[1], job.command, 'second selection');
    if (left.length === 1 && right.length === 1) {
      chosen = [left[0], right[0]];
    } else {
      const closest = closestPairBetween(left, right);
      if (!closest) {
        throw new Error(
          `${job.command}: the two selections contain only the same atom; nothing to measure.`,
        );
      }
      chosen = closest.pair;
      if (left.length * right.length > 1) {
        warnings.push(
          `Measured the closest pair between ${left.length} and ${right.length} atoms.`,
        );
      }
    }
  } else {
    chosen = job.selections.map((expr, idx) =>
      requireSingleAtom(ctx, expr, job.command, `atom ${idx + 1}`),
    );
  }
  const points = chosen.map((c) => ({ x: c.atom.x, y: c.atom.y, z: c.atom.z }));
  const { value, unit } = computeMeasurement(job.kind, points);
  const rounded = round(value, 2);
  const seq = (state.counters.measurement ?? 0) + 1;
  const name = job.name ?? `${job.autoNamePrefix} ${seq}`;
  const overlayId = nextId(state, 'overlay');
  const measurementId = nextId(state, 'measurement');
  const displayValue = formatMeasurementValue(job.kind, rounded);
  const label = `${job.kind === 'distance' ? 'Distance' : job.kind === 'angle' ? 'Angle' : 'Dihedral'} ${name}`;
  const members: AtomSelection = new Map();
  for (const c of chosen) addKeys(members, c.objectId, [c.atom.key]);
  state.overlays.push({
    id: overlayId,
    label: `${label}: ${displayValue}`,
    kind: 'measurement',
    visible: true,
    members: cloneSelection(members),
    color: '#6d28d9',
  });
  const columns: ResultColumn[] = [
    { key: 'measurement', label: 'Measurement' },
    { key: 'value', label: `Value (${unit})`, align: 'right' },
    { key: 'atoms', label: 'Atoms' },
  ];
  const atomsText = chosen.map((c) => formatAtomRef(c.atom)).join(' — ');
  const result = makeResult(state, {
    tool: job.kind,
    title: label,
    subtitle: `${displayValue} · ${chosen.map((c) => c.atom.resn + ' ' + c.atom.chain + ':' + c.atom.resi).join(' · ')}`,
    columns,
    rows: [
      {
        values: { measurement: name, value: rounded, atoms: atomsText },
        members: cloneSelection(members),
      },
    ],
    warnings,
    parameters: {
      kind: job.kind,
      atomCount: chosen.length,
    },
    units: [unit],
    algorithm: 'geometry-coordinates',
    algorithmVersion: '1.0.0',
    overlayId,
    idPrefix: 'res',
  });
  state.overlays[state.overlays.length - 1].resultId = result.id;
  addResult(state, result);
  state.measurements.push({
    id: measurementId,
    name,
    kind: job.kind,
    atoms: chosen.map(atomRef),
    value: rounded,
    unit,
    overlayId,
    resultId: result.id,
  });
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `${label}: ${displayValue} (${atomsText}).`,
    warnings: warnings.length ? warnings : undefined,
  };
}

function parseMeasurementArgs(
  command: string,
  args: string[],
  usage: string,
  fixedSelections: number,
): { name?: string; selections: string[] } {
  if (args.length === fixedSelections) {
    return { selections: args.map((a) => argText(a)) };
  }
  if (args.length === fixedSelections + 1) {
    const name = validateMeasurementName(argText(args[0]), command);
    return { name, selections: args.slice(1).map((a) => argText(a)) };
  }
  throw new Error(`Usage: ${usage}`);
}

export const distanceHandler: CommandHandler = (ctx, args) => {
  const parsed = parseMeasurementArgs('distance', args, 'distance [name,] <selection1>, <selection2>', 2);
  return runMeasurement(ctx, {
    kind: 'distance',
    command: 'distance',
    autoNamePrefix: 'distance',
    name: parsed.name,
    selections: parsed.selections,
    usage: 'distance [name,] <selection1>, <selection2>',
  });
};

export const angleHandler: CommandHandler = (ctx, args) => {
  const parsed = parseMeasurementArgs('angle', args, 'angle [name,] <selection1>, <selection2>, <selection3>', 3);
  return runMeasurement(ctx, {
    kind: 'angle',
    command: 'angle',
    autoNamePrefix: 'angle',
    name: parsed.name,
    selections: parsed.selections,
    usage: 'angle [name,] <selection1>, <selection2>, <selection3>',
  });
};

export const dihedralHandler: CommandHandler = (ctx, args) => {
  const parsed = parseMeasurementArgs(
    'dihedral',
    args,
    'dihedral [name,] <selection1>, <selection2>, <selection3>, <selection4>',
    4,
  );
  return runMeasurement(ctx, {
    kind: 'dihedral',
    command: 'dihedral',
    autoNamePrefix: 'dihedral',
    name: parsed.name,
    selections: parsed.selections,
    usage: 'dihedral [name,] <selection1>, <selection2>, <selection3>, <selection4>',
  });
};

interface AnalysisKeywordSpec {
  group: 'engine' | 'scope';
  value: string;
}

interface AnalysisArgs {
  selectionExpr?: string;
  cutoff: number;
  /** Option group → canonical value of every trailing keyword argument that was given. */
  keywords: Partial<Record<'engine' | 'scope', string>>;
}

/**
 * Splits `[selection[, cutoff]]` plus any number of trailing keyword
 * arguments. `keywords` maps each accepted keyword spelling (lower case) to
 * its option group and canonical value; anything else keeps the old "Usage"
 * error. Each option group may appear at most once, so `engine=native geometric`
 * or `scope=reference-objects scope=all-objects` is a usage error instead of a
 * silent override.
 */
function resolveAnalysisArgs(
  args: string[],
  command: string,
  usage: string,
  keywords: Record<string, AnalysisKeywordSpec>,
): AnalysisArgs {
  const positional = [...args];
  const found: Partial<Record<'engine' | 'scope', string>> = {};
  while (positional.length > 0) {
    const token = argText(positional[positional.length - 1]).toLowerCase();
    // Own property only: `in` would also match `toString`, `constructor`, …
    if (!Object.hasOwn(keywords, token)) break;
    const spec = keywords[token]!;
    if (found[spec.group] !== undefined) throw new Error(`Usage: ${usage}`);
    found[spec.group] = spec.value;
    positional.pop();
  }
  if (positional.length === 0) return { cutoff: 5, keywords: found };
  if (positional.length === 1) {
    const only = argText(positional[0]);
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(only)) {
      return { cutoff: parseFiniteNumber(positional[0], `${command} cutoff`), selectionExpr: undefined, keywords: found };
    }
    return { selectionExpr: only, cutoff: 5, keywords: found };
  }
  if (positional.length === 2) {
    const expr = argText(positional[0]);
    if (!expr) throw new Error(`Usage: ${usage}`);
    return { selectionExpr: expr, cutoff: parseFiniteNumber(positional[1], `${command} cutoff`), keywords: found };
  }
  throw new Error(`Usage: ${usage}`);
}

/**
 * Resolved snapshot of one input selection, so the computation can be audited
 * (output rows only name the atoms that produced a row).
 */
function snapshotSelection(
  role: ResultInputSelection['role'],
  selection: AtomSelection,
  expression: string | undefined,
): ResultInputSelection {
  const atoms: Record<string, string[]> = {};
  for (const [objectId, keys] of selection) {
    if (keys.size > 0) atoms[objectId] = [...keys].sort();
  }
  return { role, ...(expression ? { expression } : {}), atoms };
}

/** Environment scope shared by `pocket` and `interactions`. */
const SCOPE_KEYWORDS: Record<string, AnalysisKeywordSpec> = {
  'scope=reference-objects': { group: 'scope', value: 'reference-objects' },
  'scope=reference_objects': { group: 'scope', value: 'reference-objects' },
  'reference-objects': { group: 'scope', value: 'reference-objects' },
  reference_objects: { group: 'scope', value: 'reference-objects' },
  'scope=all-objects': { group: 'scope', value: 'all-objects' },
  'scope=all_objects': { group: 'scope', value: 'all-objects' },
  'all-objects': { group: 'scope', value: 'all-objects' },
  all_objects: { group: 'scope', value: 'all-objects' },
};

interface PocketArgs {
  selectionExpr?: string;
  cutoff: number;
  /** Explicit environment scope; undefined means "default". */
  scope?: PocketScope;
}

function resolvePocketArgs(args: string[], command: string, usage: string): PocketArgs {
  const parsed = resolveAnalysisArgs(args, command, usage, SCOPE_KEYWORDS);
  return {
    selectionExpr: parsed.selectionExpr,
    cutoff: parsed.cutoff,
    scope: parsed.keywords.scope as PocketScope | undefined,
  };
}

/** Which engine computes the contacts; undefined means "native when available". */
type InteractionsEngine = 'native' | 'geometric';

const INTERACTIONS_ENGINE_KEYWORDS: Record<string, AnalysisKeywordSpec> = {
  'engine=native': { group: 'engine', value: 'native' },
  native: { group: 'engine', value: 'native' },
  'engine=geometric': { group: 'engine', value: 'geometric' },
  geometric: { group: 'engine', value: 'geometric' },
};

function resolveInteractionsArgs(
  args: string[],
  command: string,
  usage: string,
): { selectionExpr?: string; cutoff: number; engine?: InteractionsEngine; scope?: PocketScope } {
  const parsed = resolveAnalysisArgs(args, command, usage, {
    ...INTERACTIONS_ENGINE_KEYWORDS,
    ...SCOPE_KEYWORDS,
  });
  return {
    selectionExpr: parsed.selectionExpr,
    cutoff: parsed.cutoff,
    engine: parsed.keywords.engine as InteractionsEngine | undefined,
    scope: parsed.keywords.scope as PocketScope | undefined,
  };
}

/** Display label for the object cell: one name, or "ligand → partner" when they differ. */
function objectLabel(ligandName: string | undefined, partnerName: string | undefined): string {
  const ligand = ligandName ?? '—';
  const partner = partnerName ?? '—';
  return ligand === partner ? ligand : `${ligand} → ${partner}`;
}

/** Why a native row carries no donor–H···acceptor angle. */
function angleMissingReason(category: string): string {
  return category === 'Hydrogen Bond' || category === 'Halogen Bond'
    ? 'no bonded hydrogen and no heavy neighbour available for an angle'
    : 'angle is only derived for hydrogen and halogen bonds';
}

/** Flattens the native per-provider thresholds into provenance parameters. */
function thresholdParameters(
  thresholds: { provider: string; enabled: boolean; distanceMax: number | null }[] | null,
): Record<string, string | number | boolean> {
  if (!thresholds) return {};
  const out: Record<string, string | number | boolean> = {};
  for (const threshold of thresholds) {
    out[`threshold.${threshold.provider}`] = threshold.enabled
      ? threshold.distanceMax ?? 'provider default'
      : 'off';
  }
  return out;
}

function currentSelectionOrError(ctx: CommandContext, command: string, hint: string): AtomSelection {
  const sel = ctx.state.currentSelection;
  if (selectionSize(sel) === 0) {
    throw new Error(`${command}: no selection. ${hint}`);
  }
  // Prune to live atoms.
  const pruned: AtomSelection = new Map();
  for (const obj of ctx.state.objects) {
    const keys = sel.get(obj.id);
    if (!keys) continue;
    const keep = new Set<string>();
    for (const k of keys) if (obj.byKey.has(k)) keep.add(k);
    if (keep.size) pruned.set(obj.id, keep);
  }
  if (selectionSize(pruned) === 0) throw new Error(`${command}: no selection. ${hint}`);
  return pruned;
}

export const pocketHandler: CommandHandler = async (ctx, args) => {
  const state = ctx.state;
  const usage = 'pocket [selection[, cutoff]] [scope=reference-objects|all-objects]';
  const parsed = resolvePocketArgs(args, 'pocket', usage);
  const reference = parsed.selectionExpr
    ? ctx.resolveSelection(parsed.selectionExpr)
    : currentSelectionOrError(
        ctx,
        'Pocket',
        'Select a ligand or pass a selection (pocket <selection>, [cutoff]).',
      );
  if (selectionSize(reference) === 0) {
    throw new Error(
      `Pocket: selection '${parsed.selectionExpr ?? ''}' matched no atoms (${reference.size} objects).`,
    );
  }
  const cutoff = parsed.cutoff;
  const scope: PocketScope = parsed.scope ?? 'reference-objects';
  const pocketOptions = {
    cutoff,
    heavyOnly: true,
    byres: true,
    scope,
  };
  const analysis =
    (ctx.computePocket ? await ctx.computePocket(reference, pocketOptions) : null) ??
    analyzePocket(state.objects, reference, pocketOptions);
  const warnings = [...analysis.warnings];
  const objectsWithAtoms = state.objects.filter((obj) => obj.atoms.length > 0).length;
  if (parsed.scope === undefined && objectsWithAtoms > analysis.searchedObjectIds.length) {
    // Older versions searched every loaded object. Say so instead of silently
    // returning a narrower neighbourhood for a replayed script.
    warnings.push(
      `Environment searched in the reference object only. Older MolStudio versions searched all ${objectsWithAtoms} loaded objects; add all_objects to keep that (it assumes a shared coordinate frame).`,
    );
  }
  const columns: ResultColumn[] = [
    { key: 'residue', label: 'Residue' },
    { key: 'chain', label: 'Chain' },
    { key: 'distance', label: `Min distance (Å)`, align: 'right' },
    { key: 'atoms', label: 'Atoms', align: 'right' },
    { key: 'object', label: 'Object' },
  ];
  const rows = analysis.rows.map((row) => {
    const members: AtomSelection = new Map([[row.objectId, new Set(row.members)]]);
    const obj = findObject(state, row.objectId);
    const nearest = obj?.byKey.get(row.nearestKey);
    const refObj = findObject(state, row.nearestReference.objectId);
    const refAtom = refObj?.byKey.get(row.nearestReference.key);
    return {
      values: {
        residue: `${row.resn} ${row.resi}`,
        chain: row.chain,
        distance: round(row.minDistance, 2),
        atoms: row.members.length,
        object: row.objectName,
      },
      members,
      ...(obj && nearest && refObj && refAtom
        ? {
            identity: {
              // Both ends of the reported distance, so the pair can be audited.
              ends: [makeRowAtomEnd('reference', refObj, refAtom), makeRowAtomEnd('environment', obj, nearest)],
              machine: { distance_A: row.minDistance, member_atoms: row.members.length },
            },
          }
        : {}),
    };
  });
  const overlay = makeOverlay(state, {
    label: `Ligand neighborhood (${cutoff} Å)`,
    kind: 'pocket',
    members: cloneSelection(analysis.pocket),
    color: '#0f766e',
  });
  const result = makeResult(state, {
    tool: 'pocket',
    title: `Ligand neighborhood · ${cutoff} Å`,
    subtitle: `${selectionSize(reference)} reference atoms · nearest heavy-atom distance ≤ ${cutoff} Å · whole residues (byres) · not a cavity volume or binding strength`,
    columns,
    rows,
    warnings,
    parameters: {
      cutoff,
      heavyOnly: true,
      byres: true,
      referenceAtoms: selectionSize(reference),
      scope,
      aggregation: 'one row per object + residue, nearest reference heavy-atom distance',
    },
    units: ['Å'],
    algorithm: 'pocket-contact',
    algorithmVersion: '2.0.0',
    overlayId: overlay.id,
    // Every searched object counts as an input, including objects that
    // produced no rows: moving one of them invalidates this result.
    inputObjectIds: [...new Set([...analysis.searchedObjectIds, ...reference.keys()])],
    inputSelections: [snapshotSelection('reference', reference, parsed.selectionExpr)],
  });
  overlay.resultId = result.id;
  addResult(state, result);
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Ligand neighborhood: ${rows.length} residue${rows.length === 1 ? '' : 's'}, ${selectionSize(analysis.pocket)} atoms within ${cutoff} Å.`,
    warnings: warnings.length ? warnings : undefined,
  };
};

export const interactionsHandler: CommandHandler = async (ctx, args) => {
  const state = ctx.state;
  const usage =
    'interactions [selection[, cutoff]] [engine=native|geometric] [scope=reference-objects|all-objects]';
  const parsed = resolveInteractionsArgs(args, 'interactions', usage);
  const ligand = parsed.selectionExpr
    ? ctx.resolveSelection(parsed.selectionExpr)
    : currentSelectionOrError(
        ctx,
        'Interactions',
        'Select a ligand or pass a selection (interactions <selection>, [cutoff]).',
      );
  if (selectionSize(ligand) === 0) {
    throw new Error(
      `Interactions: selection '${parsed.selectionExpr ?? ''}' matched no atoms.`,
    );
  }
  const cutoff = parsed.cutoff;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Interactions cutoff must be a positive number in Å (got '${String(cutoff)}').`);
  }
  if (cutoff > 20) {
    throw new Error(`Interactions cutoff must be at most 20 Å (got ${cutoff}).`);
  }
  const requestedEngine = parsed.engine;
  const scope: PocketScope = parsed.scope ?? 'reference-objects';
  if (scope === 'all-objects' && requestedEngine !== 'geometric') {
    // The native stack computes contacts inside one object, so honouring a
    // cross-object scope with it is impossible; never silently narrow it.
    throw new Error(
      'Interactions: scope=all_objects needs the geometric screen — the Mol* native engine computes contacts inside one object and never across objects. Re-run with engine=geometric (cross-object distances assume a shared coordinate frame).',
    );
  }
  const ligandObjectIds = [...ligand.keys()];
  const columns: ResultColumn[] = [
    { key: 'interaction', label: 'Interaction' },
    { key: 'ligandAtom', label: 'Ligand atom' },
    { key: 'residue', label: 'Residue' },
    { key: 'chain', label: 'Chain' },
    { key: 'proteinAtom', label: 'Partner atom' },
    { key: 'object', label: 'Object' },
    { key: 'distance', label: `Distance (Å)`, align: 'right' },
    { key: 'angle', label: 'Angle (°)', align: 'right' },
  ];

  // Bond adjacency per object, used to derive donor–H···acceptor angles.
  const adjacency = new Map<string, Map<string, string[]>>();
  for (const obj of state.objects) adjacency.set(obj.id, buildAdjacency(obj));

  // Native path: Mol*'s computed non-covalent interaction providers (the same
  // stack behind its focus-representation interaction visuals). The domain
  // geometric screen remains the headless fallback when no viewer is mounted.
  // An empty native array is a real zero-hit result and must never fall back.
  const native = requestedEngine === 'geometric' ? null : await ctx.computeInteractions(ligand, cutoff);
  if (requestedEngine === 'native' && native === null) {
    throw new Error(
      'Interactions: the Mol* native engine was requested but no 3D viewer is mounted. Mount the viewer, or re-run with engine=geometric to use the heavy-atom geometric screen instead.',
    );
  }
  let rows: {
    values: Record<string, string | number>;
    members: AtomSelection;
    identity?: ResultRowIdentity;
  }[];
  let overlayMembers: AtomSelection;
  let warnings: string[];
  let counts: Record<string, number>;
  let algorithm: string;
  let algorithmVersion: string;
  let parameters: Record<string, string | number | boolean>;
  let engineLabel: string;
  let aggregation: string;
  let cutoffText: string;
  let overlayLabel: string;
  let overlayCutoff: number;
  let searchedObjectIds: string[];
  if (native) {
    rows = [];
    overlayMembers = new Map();
    counts = {};
    let partialFeatureRows = 0;
    let repOutsideSelectionRows = 0;
    for (const contact of native) {
      const ligandObj = findObject(state, contact.ligandObjectId);
      const partnerObj = findObject(state, contact.partnerObjectId);
      const ligandAtom = ligandObj?.byKey.get(contact.ligandKey);
      const partnerAtom = partnerObj?.byKey.get(contact.partnerKey);
      if (!ligandObj || !partnerObj || !ligandAtom || !partnerAtom) continue;
      counts[contact.category] = (counts[contact.category] ?? 0) + 1;
      const members: AtomSelection = new Map();
      addKeys(members, contact.ligandObjectId, [contact.ligandKey]);
      addKeys(members, contact.partnerObjectId, [contact.partnerKey]);
      addKeys(overlayMembers, contact.ligandObjectId, [contact.ligandKey]);
      addKeys(overlayMembers, contact.partnerObjectId, [contact.partnerKey]);
      const angle = contactAngle(contact.category, ligandAtom, partnerAtom, ligandObj, partnerObj, adjacency);
      const hasFeatureInfo =
        contact.ligandFeatureKeys !== undefined && contact.ligandSelectedKeys !== undefined;
      const isPartial = contact.partialFeatureMatch === true;
      const repSelected = contact.representativeSelected ?? true;
      if (isPartial) partialFeatureRows += 1;
      if (hasFeatureInfo && !repSelected) repOutsideSelectionRows += 1;
      rows.push({
        values: {
          interaction: contact.category,
          ligandAtom: ligandAtom.name,
          residue: `${partnerAtom.resn} ${partnerAtom.resi}`,
          chain: partnerAtom.chain,
          proteinAtom: partnerAtom.name,
          object: objectLabel(ligandObj.name, partnerObj.name),
          distance: Math.round(contact.distance * 100) / 100,
          angle: angle === null ? '—' : angle.value.toFixed(1),
        },
        members,
        identity: {
          ends: [
            makeRowAtomEnd('ligand', ligandObj, ligandAtom),
            makeRowAtomEnd('partner', partnerObj, partnerAtom),
          ],
          machine: {
            distance_A: contact.distance,
            ...(angle === null ? {} : { angle_deg: angle.value, angle_method: angle.method }),
            ...(hasFeatureInfo
              ? {
                  ligand_feature_match: isPartial ? 'partial' : 'full',
                  representative_in_selection: repSelected ? 'true' : 'false',
                  ligand_selected_keys: contact.ligandSelectedKeys!.join(' '),
                  ligand_feature_keys: contact.ligandFeatureKeys!.join(' '),
                  ...(contact.partnerFeatureKeys
                    ? { partner_feature_keys: contact.partnerFeatureKeys.join(' ') }
                    : {}),
                }
              : {}),
          },
          ...(angle === null ? { missing: { angle: angleMissingReason(contact.category) } } : {}),
        },
      });
    }
    warnings = [
      'Mol* native contacts: each object is computed on its own and contacts are never paired across objects; one row per interaction type + closest representative atom pair.',
      `The requested ${cutoff} Å is the cap handed to every provider; each provider classifies with its own threshold (see the threshold.* parameters), so it is not a universal cutoff.`,
      'Angles are explicit D–H···A angles when a bonded hydrogen exists, otherwise heavy-atom surrogates (see angle_method).',
    ];
    if (partialFeatureRows > 0) {
      warnings.push(
        `${partialFeatureRows} contact row${partialFeatureRows === 1 ? '' : 's'} matched a partial multi-atom Mol* feature (${repOutsideSelectionRows} with representative atom outside the input selection); complete feature semantics are preserved and recorded in ligand_selected_keys / ligand_feature_keys.`,
      );
    }
    if (rows.length === 0) {
      warnings.push(`Mol* native providers found no contacts within ${cutoff} Å of the ligand.`);
    }
    const thresholds = ctx.describeInteractionThresholds?.(cutoff) ?? null;
    const enabledCaps = (thresholds ?? [])
      .filter((threshold) => threshold.enabled && typeof threshold.distanceMax === 'number')
      .map((threshold) => threshold.distanceMax as number);
    const providerCap = enabledCaps.length > 0 ? Math.max(...enabledCaps) : null;
    const providerFloor = enabledCaps.length > 0 ? Math.min(...enabledCaps) : null;
    algorithm = 'molstar-nci';
    algorithmVersion = '5.0.0';
    engineLabel = 'Mol* native';
    aggregation = 'one row per interaction type + closest representative atom pair, per object';
    parameters = {
      engine: 'molstar-native',
      cutoffRequested: cutoff,
      ...(providerCap === null ? {} : { cutoffProviderCap: providerCap }),
      cutoffSemantics:
        providerCap === null
          ? 'provider thresholds were not recorded; the requested cutoff is the cap handed to every provider and each provider classifies with its own threshold'
          : 'cap handed to every provider; each enabled provider classifies with its own distanceMax (see threshold.*), so this is not a universal classification cutoff',
      distanceSemantics:
        'closest distance between the representative atoms of the two interacting features; a provider feature distance may differ',
      aggregation,
      scope: 'reference-objects',
      filteredContactsExcluded: true,
      ...thresholdParameters(thresholds),
    };
    // A single scalar would misdescribe the run: each enabled provider applies
    // its own threshold, so the subtitle names the range that was in play.
    if (providerCap === null || providerFloor === null) {
      cutoffText = 'within provider thresholds';
    } else {
      const parts = [`widest ${providerCap} Å`];
      if (providerFloor !== providerCap) parts.push(`tightest ${providerFloor} Å`);
      if (providerCap !== cutoff) parts.push(`requested ${cutoff} Å`);
      cutoffText = `within provider thresholds (${parts.join(', ')})`;
    }
    overlayLabel = `Interactions (native · requested ${cutoff} Å)`;
    overlayCutoff = cutoff;
    // Only objects carrying ligand atoms are ever visited by the native stack.
    searchedObjectIds = ligandObjectIds.filter((objectId) => {
      const obj = findObject(state, objectId);
      return !!obj && (ligand.get(objectId)?.size ?? 0) > 0;
    });
  } else {
    const analysis = analyzeInteractions(state.objects, ligand, { cutoff, scope });
    rows = analysis.rows.map((r) => {
      const ligandObj = findObject(state, r.ligand.objectId);
      const partnerObj = findObject(state, r.partner.objectId);
      const ligandAtom = ligandObj?.byKey.get(r.ligand.key);
      const partnerAtom = partnerObj?.byKey.get(r.partner.key);
      return {
        values: { ...r.values, object: objectLabel(ligandObj?.name, partnerObj?.name), angle: '—' },
        members: r.members,
        ...(ligandObj && partnerObj && ligandAtom && partnerAtom
          ? {
              identity: {
                ends: [
                  makeRowAtomEnd('ligand', ligandObj, ligandAtom),
                  makeRowAtomEnd('partner', partnerObj, partnerAtom),
                ],
                machine: { distance_A: r.distance },
                missing: { angle: 'geometric screen derives no donor–H···acceptor angle' },
              },
            }
          : {}),
      };
    });
    overlayMembers = analysis.overlay;
    warnings = [...analysis.warnings];
    const objectsWithAtoms = state.objects.filter((obj) => obj.atoms.length > 0).length;
    if (parsed.scope === undefined && objectsWithAtoms > analysis.searchedObjectIds.length) {
      // Older versions screened every loaded object against every ligand atom.
      warnings.push(
        `Environment searched in the ligand object only. Older MolStudio versions searched all ${objectsWithAtoms} loaded objects; add all_objects to keep that (it assumes a shared coordinate frame).`,
      );
    }
    counts = analysis.counts;
    algorithm = 'contacts-heuristic';
    algorithmVersion = '2.0.0';
    engineLabel = 'geometric screen';
    aggregation = 'one row per category + ligand object + ligand residue + environment object + environment residue, closest pair';
    parameters = {
      engine: 'geometric-screen',
      cutoffRequested: cutoff,
      cutoffEffective: analysis.cutoff,
      aggregation,
      scope,
      ligandAtoms: selectionSize(ligand),
      saltBridge: 4.0,
      hbond: 3.5,
      hydrophobic: 4.0,
    };
    cutoffText =
      analysis.cutoff === cutoff
        ? `≤ ${analysis.cutoff} Å`
        : `≤ ${analysis.cutoff} Å (requested ${cutoff} Å)`;
    overlayLabel = `Interactions (≤ ${analysis.cutoff} Å)`;
    overlayCutoff = analysis.cutoff;
    searchedObjectIds = analysis.searchedObjectIds;
  }

  const overlay = makeOverlay(state, {
    label: overlayLabel,
    kind: 'interactions',
    members: cloneSelection(overlayMembers),
    color: '#be185d',
    ligand: cloneSelection(ligand),
    cutoff: overlayCutoff,
    // Distances are the point of the overlay, so they are drawn as soon as the
    // interactions appear; the results card toggle still hides them on demand.
    showLabels: true,
    engine: native ? 'native' : 'geometric',
  });
  const countsText = Object.entries(counts)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  const result = makeResult(state, {
    tool: 'interactions',
    title: `Ligand interactions · ${engineLabel}`,
    subtitle: `${rows.length} contact row${rows.length === 1 ? '' : 's'} ${cutoffText}${countsText ? ` (${countsText})` : ''}`,
    columns,
    rows,
    warnings,
    parameters,
    units: ['Å'],
    algorithm,
    algorithmVersion,
    overlayId: overlay.id,
    // Only the objects this engine actually searched are inputs: editing an
    // object that was never searched must not mark the result stale.
    inputObjectIds: [...new Set([...searchedObjectIds, ...ligandObjectIds])],
    inputSelections: [snapshotSelection('ligand', ligand, parsed.selectionExpr)],
  });
  overlay.resultId = result.id;
  addResult(state, result);
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Interactions (${engineLabel}): ${rows.length} contact row${rows.length === 1 ? '' : 's'} ${cutoffText}${countsText ? ` (${countsText})` : ''}.`,
    warnings: warnings.length ? warnings : undefined,
  };
};
