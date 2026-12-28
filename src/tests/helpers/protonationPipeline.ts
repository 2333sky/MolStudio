/**
 * Full-lineage protonation / metal-coordination pipeline harness for Issue #25 tests.
 *
 * One pipeline run executes on a single DomainObject id lineage and never mocks
 * topology in the end-to-end scenarios:
 *   1. real Mol* parse (`loadHeadlessStructure` -> `createDomainObject`),
 *   2. bond/coordination perception (`perceiveCoordination` on `obj.bonds`),
 *   3. C3 protonation assignment (`assignProtonationStates` via `computeHydrogens`
 *      with real Mol* `ValenceModelProvider` hints + `ProtonationDecision` report),
 *   4. H placement & source write-back (`computeHydrogens` + `addHydrogensToSource`),
 *   5. real `hAddHandler` execution -> `ctx.parseStructure` real Mol* reparse of the
 *      rewritten source text into the SAME object id (revision + 1),
 *   6. post-reparse coordination re-perception and bond-adjacency H lookup.
 */
import { hAddHandler } from '../../commands/handlers/display';
import type { CommandContext, CommandRunResult } from '../../commands/context';
import {
  computeHeadlessInteractions,
  loadHeadlessStructure,
  type HeadlessLoadedStructure,
} from '../../engine/molstarCore';
import type { ViewerNativeInteraction } from '../../engine/types';
import { createDomainObject, emptyDomain, type DomainObject, type DomainState } from '../../domain/state';
import type { AtomBond, AtomRecord, AtomSelection } from '../../domain/atoms';
import { addHydrogensToSource } from '../../domain/sourceTransform';
import {
  computeHydrogens,
  type AtomValenceHint,
  type HydrogenPlacement,
  type NTerminusDecision,
  type NTerminusPolicy,
} from '../../tools/hydrogens';
import {
  assignProtonationStates,
  perceiveCoordination,
  type CoordinationSite,
  type ProtonationDecision,
  type ProtonationOptions,
} from '../../tools/protonation';
import { createSelectionEvalContext, evaluateSelectionText } from '../../selection/evaluate';
import { selectionToExpression } from '../../selection/targets';

export type ProtonationPipelineStage =
  | 'parsing'
  | 'topology'
  | 'protonation-assignment'
  | 'writeback'
  | 'reparse';

/** Error carrying the exact pipeline stage where a failure occurred (AC4). */
export class ProtonationPipelineError extends Error {
  readonly stage: ProtonationPipelineStage;
  readonly originalError: unknown;

  constructor(stage: ProtonationPipelineStage, message: string, originalError?: unknown) {
    super(message);
    this.name = 'ProtonationPipelineError';
    this.stage = stage;
    this.originalError = originalError;
  }
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function wrapStageError(stage: ProtonationPipelineStage, err: unknown): ProtonationPipelineError {
  if (err instanceof ProtonationPipelineError) return err;
  return new ProtonationPipelineError(stage, `[${stage}] ${describeError(err)}`, err);
}

export interface DonorSelector {
  chain: string;
  resi: string;
  resn: string;
  name: string;
  altloc?: string;
}

/** Find exactly one heavy/atom record matching an identity selector, or throw descriptively. */
export function findDonorAtom(
  atoms: ReadonlyArray<AtomRecord>,
  selector: DonorSelector,
): AtomRecord {
  const matches = atoms.filter(
    (a) =>
      a.chain === selector.chain &&
      String(a.resi) === String(selector.resi) &&
      a.resn === selector.resn &&
      a.name === selector.name &&
      (selector.altloc === undefined || (a.altloc || '') === selector.altloc),
  );
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 atom for selector ${JSON.stringify(selector)}, found ${matches.length}: ${matches
        .map((m) => m.key)
        .join(', ')}`,
    );
  }
  return matches[0]!;
}

/**
 * Attached hydrogen atoms for `parent` discovered from the bond graph (`obj.bonds`),
 * never from residue/name conventions alone.
 */
export function attachedHydrogensOf(
  parent: AtomRecord | string,
  obj: Pick<DomainObject, 'atoms' | 'byKey' | 'bonds'>,
): AtomRecord[] {
  const parentAtom = typeof parent === 'string' ? obj.byKey.get(parent) : obj.byKey.get(parent.key) ?? parent;
  if (!parentAtom) {
    throw new Error(`attachedHydrogensOf: parent atom not found (${typeof parent === 'string' ? parent : parent.key})`);
  }
  const neighborKeys = new Set<string>();
  for (const b of obj.bonds) {
    if (b.a === parentAtom.key) neighborKeys.add(b.b);
    else if (b.b === parentAtom.key) neighborKeys.add(b.a);
  }
  const hydrogens: AtomRecord[] = [];
  for (const key of neighborKeys) {
    const atom = obj.byKey.get(key);
    if (atom && (atom.isHydrogen || atom.elem.toUpperCase() === 'H')) hydrogens.push(atom);
  }
  return hydrogens.sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

/** Covalent heavy-atom neighbor keys of an atom (bond-graph adjacency). */
export function bondedHeavyNeighborKeys(
  atomKey: string,
  obj: Pick<DomainObject, 'atoms' | 'byKey' | 'bonds'>,
): string[] {
  const out = new Set<string>();
  for (const b of obj.bonds) {
    const other = b.a === atomKey ? b.b : b.b === atomKey ? b.a : undefined;
    if (!other) continue;
    const atom = obj.byKey.get(other);
    if (atom && !atom.isHydrogen && atom.elem.toUpperCase() !== 'H') out.add(other);
  }
  return [...out].sort();
}

export interface ProtonationPipelineHooks {
  beforeParse?: () => void;
  beforeTopology?: (before: DomainObject) => void;
  beforeAssignment?: (before: DomainObject) => void;
  /** Transform placement list right before source write-back (fault injection or custom inputs). */
  beforeWriteback?: (placements: HydrogenPlacement[]) => HydrogenPlacement[];
  /** Transform source text right before real reparse inside `ctx.parseStructure`. */
  beforeReparse?: (appendedSourceText: string) => string;
}

export interface RunProtonationPipelineInput {
  objectId: string;
  name?: string;
  format: 'pdb' | 'mmcif';
  sourceText: string;
  initialRevision?: number;
  hAddArgs?: string[];
  /** Run harness-side preflight computeHydrogens + addHydrogensToSource before hAddHandler (default true). */
  runPreflight?: boolean;
  nTerminus?: NTerminusPolicy;
  coordinationPolicy?: 'auto' | 'off';
  protonationOptions?: Partial<ProtonationOptions>;
  hooks?: ProtonationPipelineHooks;
}

export interface ProtonationPipelineRun {
  state: DomainState;
  ctx: CommandContext;
  before: DomainObject;
  after: DomainObject;
  coordinationBefore: CoordinationSite[];
  coordinationAfter: CoordinationSite[];
  valenceHintsBefore: Map<string, AtomValenceHint>;
  preflightDecisions: ProtonationDecision[] | null;
  preflightWarnings: string[] | null;
  preflightPlacements: HydrogenPlacement[] | null;
  preflightNTerminusReport: NTerminusDecision[] | null;
  preflightWritebackText: string | null;
  commandResult: CommandRunResult | void;
  reparseCalls: number;
}

function selectionKeysForExpr(expr: string, state: DomainState, objectId: string): Set<string> {
  const sel = evaluateSelectionText(expr, createSelectionEvalContext(state));
  return new Set(sel.get(objectId) ?? []);
}

function positionalFilterExpr(hAddArgs: readonly string[]): string {
  for (const arg of hAddArgs) {
    const trimmed = arg.trim();
    if (!trimmed) continue;
    if (/^(n_terminus|protonation|coordination)\s*=/i.test(trimmed)) continue;
    return trimmed;
  }
  return 'all';
}

/**
 * Execute the full parse -> topology -> protonation assignment -> write-back ->
 * real `hAddHandler` reparse pipeline on one DomainObject id lineage.
 */
export async function runProtonationPipeline(
  input: RunProtonationPipelineInput,
): Promise<ProtonationPipelineRun> {
  const state = emptyDomain();
  const loadedBySourceText = new Map<string, HeadlessLoadedStructure>();
  const formatOf = (fmt: 'pdb' | 'mmcif' | 'unknown'): 'pdb' | 'mmcif' =>
    fmt === 'pdb' || fmt === 'mmcif' ? fmt : input.format;

  // Stage 1: real initial parsing (never mocked).
  let before: DomainObject;
  try {
    input.hooks?.beforeParse?.();
    const loaded = await loadHeadlessStructure(input.objectId, input.format, input.sourceText);
    loadedBySourceText.set(input.sourceText, loaded);
    const { object } = createDomainObject({
      id: input.objectId,
      name: input.name ?? input.objectId,
      format: input.format,
      sourceText: input.sourceText,
      revision: input.initialRevision ?? 1,
      info: {
        table: loaded.table,
        bonds: loaded.table.bonds,
        warnings: [],
        hasLigand: loaded.table.atoms.some((a) => a.isOrganic),
        hasPlddt: false,
      },
    });
    before = object;
    state.objects.push(object);
  } catch (err) {
    throw wrapStageError('parsing', err);
  }

  const computeRealValenceHints = async (
    obj: DomainObject,
  ): Promise<Map<string, AtomValenceHint>> => {
    let loaded = loadedBySourceText.get(obj.sourceText);
    if (!loaded) {
      loaded = await loadHeadlessStructure(obj.id, formatOf(obj.format), obj.sourceText);
      loadedBySourceText.set(obj.sourceText, loaded);
    }
    return new Map(loaded.valenceHints);
  };

  let reparseCalls = 0;
  let changed = false;
  const resolveSelector = (selector: string): Set<string> =>
    selectionKeysForExpr(selector, state, input.objectId);

  const ctx: CommandContext = {
    state,
    source: 'script',
    markChanged: () => {
      changed = true;
    },
    isChanged: () => changed,
    isStale: () => false,
    resolveSelection: (expr: string): AtomSelection => {
      const all = evaluateSelectionText(expr, createSelectionEvalContext(state));
      const pruned = new Map<string, Set<string>>();
      for (const [objId, keys] of all) {
        const obj = state.objects.find((o) => o.id === objId);
        if (!obj) continue;
        pruned.set(objId, new Set([...keys].filter((k) => obj.byKey.has(k))));
      }
      return pruned;
    },
    selectionText: (sel) => selectionToExpression(sel, state.objects),
    parseStructure: async (params) => {
      reparseCalls++;
      try {
        const finalText = input.hooks?.beforeReparse
          ? input.hooks.beforeReparse(params.sourceText)
          : params.sourceText;
        const fmt = formatOf(params.format);
        const loaded = await loadHeadlessStructure(params.objectId, fmt, finalText);
        loadedBySourceText.set(finalText, loaded);
        return createDomainObject({
          id: params.objectId,
          name: params.name,
          format: fmt,
          sourceText: finalText,
          ...(params.sourceUrl !== undefined ? { sourceUrl: params.sourceUrl } : {}),
          ...(params.sourceHash !== undefined ? { sourceHash: params.sourceHash } : {}),
          ...(params.revision !== undefined ? { revision: params.revision } : {}),
          info: {
            table: loaded.table,
            bonds: loaded.table.bonds,
            warnings: [],
            hasLigand: loaded.table.atoms.some((a) => a.isOrganic),
            hasPlddt: false,
          },
        });
      } catch (err) {
        throw wrapStageError('reparse', err);
      }
    },
    focusAtoms: async () => {},
    resetCamera: async () => {},
    capturePng: async () => {},
    openFilePicker: () => {},
    setActiveResult: () => {},
    setDrawer: () => {},
    notify: () => {},
    hasViewer: () => false,
    computeInteractions: async () => null,
    computeValenceHints: async (objectId: string) => {
      const obj = state.objects.find((o) => o.id === objectId);
      if (!obj) throw new Error(`computeValenceHints: unknown object '${objectId}'`);
      return computeRealValenceHints(obj);
    },
    getCameraSnapshot: () => null,
    setCameraSnapshot: () => {},
    undo: () => false,
    redo: () => false,
  };

  // Stage 2: bond/coordination topology perception.
  let coordinationBefore: CoordinationSite[];
  let valenceHintsBefore: Map<string, AtomValenceHint>;
  try {
    input.hooks?.beforeTopology?.(before);
    coordinationBefore = perceiveCoordination(before.atoms, before.bonds);
    valenceHintsBefore = await computeRealValenceHints(before);
    if (!(valenceHintsBefore.size > 0)) {
      throw new Error('Real Mol* ValenceModelProvider returned zero valence hints.');
    }
  } catch (err) {
    throw wrapStageError('topology', err);
  }

  // Stage 3: protonation assignment preflight (same computeHydrogens call shape as hAddHandler).
  const filter = selectionKeysForExpr(positionalFilterExpr(input.hAddArgs ?? []), state, input.objectId);
  let preflightDecisions: ProtonationDecision[] | null = null;
  let preflightWarnings: string[] | null = null;
  let preflightPlacements: HydrogenPlacement[] | null = null;
  let preflightNTerminusReport: NTerminusDecision[] | null = null;
  if (input.runPreflight !== false) {
    try {
      input.hooks?.beforeAssignment?.(before);
      const warnCollector: string[] = [];
      const report: ProtonationDecision[] = [];
      const nTermReport: NTerminusDecision[] = [];
      const placements = computeHydrogens(
        before.atoms,
        before.bonds,
        filter,
        valenceHintsBefore,
        {
          warnings: warnCollector,
          nTerminus: input.nTerminus ?? 'auto',
          nTerminusReport: nTermReport,
          protonation: {
            coordinationPolicy: input.coordinationPolicy ?? 'auto',
            resolveSelector,
            filter,
            ...(input.protonationOptions ?? {}),
            protonationReport: report,
          },
        },
      );
      preflightDecisions = report;
      preflightWarnings = warnCollector;
      preflightPlacements = placements;
      preflightNTerminusReport = nTermReport;
    } catch (err) {
      throw wrapStageError('protonation-assignment', err);
    }
  }

  // Stage 4: source write-back preflight.
  let preflightWritebackText: string | null = null;
  if (preflightPlacements !== null) {
    try {
      const placements = input.hooks?.beforeWriteback
        ? input.hooks.beforeWriteback(preflightPlacements)
        : preflightPlacements;
      preflightWritebackText = addHydrogensToSource(input.format, before.sourceText, placements).text;
    } catch (err) {
      throw wrapStageError('writeback', err);
    }
  }

  // Stage 5: production hAddHandler (runs assignment + write-back + real reparse on state).
  let commandResult: CommandRunResult | void;
  try {
    commandResult = await hAddHandler(ctx, input.hAddArgs ?? [], '');
  } catch (err) {
    if (err instanceof ProtonationPipelineError) throw err;
    const msg = describeError(err);
    const stage: ProtonationPipelineStage = /cannot add hydrogens safely|writeback/i.test(msg)
      ? 'writeback'
      : 'protonation-assignment';
    throw wrapStageError(stage, err);
  }

  const after = state.objects.find((o) => o.id === input.objectId);
  if (!after) throw new Error(`Object '${input.objectId}' missing from state after hAddHandler.`);

  // Stage 6: post-reparse coordination perception.
  let coordinationAfter: CoordinationSite[];
  try {
    coordinationAfter = perceiveCoordination(after.atoms, after.bonds);
  } catch (err) {
    throw wrapStageError('topology', err);
  }

  return {
    state,
    ctx,
    before,
    after,
    coordinationBefore,
    coordinationAfter,
    valenceHintsBefore,
    preflightDecisions,
    preflightWarnings,
    preflightPlacements,
    preflightNTerminusReport,
    preflightWritebackText,
    commandResult,
    reparseCalls,
  };
}

export function pairKey(aKey: string, bKey: string): string {
  return [aKey, bKey].sort().join('|');
}

/** Existing Mol* NCI H-bond classification on the freshly parsed `obj.sourceText`. */
export async function computeMk1HydrogenBonds(
  obj: DomainObject,
  cutoff: number,
  ligandResn = 'MK1',
): Promise<{ contacts: ViewerNativeInteraction[]; pairKeys: string[]; pairDistances: Map<string, number>; loaded: HeadlessLoadedStructure }> {
  const loaded = await loadHeadlessStructure(obj.id, formatOfSource(obj.format), obj.sourceText);
  const ligandKeys = new Set(
    loaded.table.atoms.filter((a) => a.resn === ligandResn).map((a) => a.key),
  );
  const contacts = await computeHeadlessInteractions(
    new Map([[obj.id, loaded]]),
    new Map([[obj.id, ligandKeys]]),
    cutoff,
  );
  const hb = contacts.filter((c) => c.category === 'Hydrogen Bond');
  const pairDistances = new Map<string, number>();
  for (const c of hb) {
    pairDistances.set(pairKey(c.ligandKey, c.partnerKey), c.distance);
  }
  return {
    contacts: hb,
    pairKeys: [...pairDistances.keys()].sort(),
    pairDistances,
    loaded,
  };
}

function formatOfSource(format: DomainObject['format']): 'pdb' | 'mmcif' {
  return format === 'pdb' ? 'pdb' : 'mmcif';
}

export { assignProtonationStates, perceiveCoordination };
export type { AtomBond };
