/**
 * `tmol` — Rosetta TMol energy/packing jobs against the MolStudio provider.
 *
 * Everything the tool does goes through the command layer, so each job is one
 * undo step, results land in the existing results panel, and colours are
 * written into the existing atom-colour state (no Mol* adapter changes).
 *
 * Trust rule: an edit (repack / minimize / relax / mutate) only replaces the
 * displayed structure when the provider says the residue mapping is safe to
 * write back and the returned artifact hashes to the SHA-256 the provider
 * reported. A failed check leaves the scene exactly as it was.
 */

import { tmolEnabled } from '../../app/extensionHost';
import { ACTION_OPERATION } from '../../tmol/params';
import {
  HETEROGENEOUS_SCORE_CAVEAT,
  compareResults,
  formatBytes,
  planBatches,
  type TmolComparisonRow,
} from '../../tmol/analysis';
import { addKeys, normalizeResi, type AtomSelection, type AtomRecord } from '../../domain/atoms';
import {
  addResult,
  ensureColors,
  findObjectByName,
  makeResult,
  REP_KINDS,
  type DomainObject,
  type DomainState,
} from '../../domain/state';
import { hashText } from '../../domain/hash';
import type { ResultColumn } from '../../domain/types';
import type { CommandContext, CommandHandler, CommandRunResult, CommandSpec } from '../context';
import { argText } from '../helpers';
import {
  TmolClient,
  TmolCancelUnconfirmedError,
  TmolCancelledError,
  TmolIntegrityError,
} from '../../tmol/client';
import { buildResidueColorMap, residueColorKey } from '../../tmol/colors';
import { cancelActiveTmolJob, registerTmolJobCancel } from '../../tmol/jobs';
import { normalizeBackendUrl } from '../../tmol/backend';
import { sha256Hex } from '../../tmol/sha256';
import {
  ACTION_LABEL,
  buildTmolTask,
  readTmolBatchParams,
  readTmolJobsParams,
  readTmolParams,
  splitTmolArgs,
  splitTmolMultiArgs,
} from '../../tmol/params';
import { toPdbText } from '../../tmol/pdbText';
import {
  appendRevision,
  createHistory,
  currentRevision,
  revisionTree,
  stepHistory,
  verifyRevision,
  type NewRevisionInput,
} from '../../tmol/revisions';
import { resultKey, useTmolStore } from '../../tmol/store';
import {
  isTmolEditAction,
  TMOL_MAX_ATOMS,
  TMOL_MAX_RESIDUE_ROWS,
  TMOL_PROTOCOL,
  type TmolActionId,
  type TmolBatchTask,
  type TmolCapabilities,
  type TmolInputFormat,
  type TmolInspectReport,
  type TmolJobResult,
  type TmolRevisionHistory,
  type TmolScoreSnapshot,
} from '../../tmol/types';

export const TMOL_USAGE =
  'tmol <score|gradients|repack|minimize|relax|mutate|batch|attach|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color|jobs|compare> [object[, key=value ...]]';

const NO_BACKEND =
  'tmol: no backend configured. Open the TMol panel or run "tmol backend <url>".';

function requireBackendUrl(): string {
  const url = useTmolStore.getState().backendUrl;
  if (!url) throw new Error(NO_BACKEND);
  return url;
}

function makeClient(): TmolClient {
  return new TmolClient({ baseUrl: requireBackendUrl() });
}

/**
 * The provider states which protocol it speaks; a job is never sent to one
 * that answers something else, because the task shape differs.
 */
async function requireCapabilities(): Promise<TmolCapabilities> {
  const store = useTmolStore.getState();
  if (!store.capabilities) await store.checkCapabilities();
  const capabilities = useTmolStore.getState().capabilities;
  if (!capabilities) {
    throw new Error('The TMol backend did not report its capabilities.');
  }
  if (capabilities.protocol !== TMOL_PROTOCOL) {
    throw new Error(
      `Unsupported provider protocol '${capabilities.protocol ?? 'unknown'}'; MolStudio speaks ${TMOL_PROTOCOL}.`,
    );
  }
  return capabilities;
}

function errorText(error: unknown): string {
  if (error instanceof TmolCancelledError) {
    return 'The TMol job was cancelled; nothing was changed.';
  }
  if (error instanceof TmolCancelUnconfirmedError) {
    // The backend never confirmed the stop, so do not claim the job is gone.
    return `${error.message} Nothing was changed.`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function formatScore(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '—' : value.toFixed(2);
}

function resolveObject(ctx: CommandContext, raw: string | null, command: string): DomainObject {
  const state = ctx.state;
  if (raw) {
    const found =
      state.objects.find((obj) => obj.id === raw) ?? findObjectByName(state, raw);
    if (!found) {
      const loaded = state.objects.map((obj) => obj.name).join(', ') || 'none';
      throw new Error(`${command}: no object named '${raw}'. Loaded: ${loaded}.`);
    }
    return found;
  }
  if (state.objects.length === 0) throw new Error(`${command}: no structure loaded.`);
  if (state.objects.length === 1) return state.objects[0];
  const touched = state.objects.filter(
    (obj) => (state.currentSelection.get(obj.id)?.size ?? 0) > 0,
  );
  if (touched.length === 1) return touched[0];
  throw new Error(
    `${command}: name the object to use (${state.objects.map((obj) => obj.name).join(', ')}).`,
  );
}

/** The structure that leaves the app, in the format the provider is told to read. */
function structureForJob(obj: DomainObject): { text: string; format: TmolInputFormat } {
  if (obj.superpose) {
    throw new Error(
      `'${obj.name}' carries a Superpose fit. Restore its coordinates before running a TMol job.`,
    );
  }
  if (obj.format === 'mmcif') return { text: obj.sourceText, format: 'cif' };
  if (obj.format === 'pdb') return { text: obj.sourceText, format: 'pdb' };
  return { text: toPdbText(obj.atoms), format: 'pdb' };
}

function residueMembers(obj: DomainObject): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const atom of obj.atoms) {
    const keys = map.get(atom.residueKey);
    if (keys) keys.push(atom.key);
    else map.set(atom.residueKey, [atom.key]);
  }
  return map;
}

function selectionFor(obj: DomainObject, keys: readonly string[]): AtomSelection {
  const members: AtomSelection = new Map();
  addKeys(members, obj.id, keys);
  return members;
}

async function parseReplacement(
  ctx: CommandContext,
  obj: DomainObject,
  text: string,
  format: 'pdb' | 'mmcif',
) {
  return ctx.parseStructure({
    objectId: obj.id,
    name: obj.name,
    format,
    sourceText: text,
    sourceUrl: obj.sourceUrl,
    sourceHash: hashText(text),
    revision: obj.revision + 1,
    probe: true,
  });
}

/** What makes an atom the same atom across a replacement: residue + name. */
function atomIdentity(atom: AtomRecord): string {
  return `${atom.chain}\u0000${atom.resi}\u0000${atom.name}\u0000${atom.altloc}`;
}

/**
 * Per-atom state (representation masks, colours, rep colours, labels) is keyed
 * by `chain:resi:resn:name`, so a residue whose name changed — a mutation, or
 * a revision switch — would silently lose every mask, colour and label that
 * pointed at it. Rebuild those maps by residue + atom name so they follow the
 * residue; keys with no counterpart in the new structure are dropped.
 */
function remapPerAtomKeys(state: DomainState, before: DomainObject, after: DomainObject): void {
  const byIdentity = new Map<string, string[]>();
  for (const atom of after.atoms) {
    const identity = atomIdentity(atom);
    const bucket = byIdentity.get(identity);
    if (bucket) bucket.push(atom.key);
    else byIdentity.set(identity, [atom.key]);
  }
  const used = new Map<string, number>();
  const remap = new Map<string, string>();
  for (const atom of before.atoms) {
    const identity = atomIdentity(atom);
    const index = used.get(identity) ?? 0;
    const next = byIdentity.get(identity)?.[index];
    if (next === undefined) continue;
    used.set(identity, index + 1);
    remap.set(atom.key, next);
  }
  if (remap.size === 0) return;

  const masks = state.masks.get(after.id);
  if (masks) {
    for (const kind of REP_KINDS) {
      const keys = masks[kind];
      if (!keys || keys.size === 0) continue;
      const next = new Set<string>();
      for (const key of keys) {
        const mapped = remap.get(key);
        if (mapped !== undefined) next.add(mapped);
      }
      masks[kind] = next;
    }
  }

  const remapRecord = (record: Map<string, string>): Map<string, string> => {
    const next = new Map<string, string>();
    for (const [key, value] of record) {
      const mapped = remap.get(key);
      if (mapped !== undefined) next.set(mapped, value);
    }
    return next;
  };

  const colors = state.colors.get(after.id);
  if (colors) state.colors.set(after.id, remapRecord(colors));

  const repColors = state.repColors.get(after.id);
  if (repColors) {
    for (const [kind, record] of repColors) repColors.set(kind, remapRecord(record));
  }

  const labels = state.labels.get(after.id);
  if (labels) state.labels.set(after.id, remapRecord(labels));

  const remapKeySet = (keys: Set<string>): Set<string> => {
    const next = new Set<string>();
    for (const key of keys) {
      const mapped = remap.get(key);
      if (mapped !== undefined) next.add(mapped);
    }
    return next;
  };
  const current = state.currentSelection.get(after.id);
  if (current) {
    const remapped = remapKeySet(current);
    if (remapped.size > 0) state.currentSelection.set(after.id, remapped);
    else state.currentSelection.delete(after.id);
  }
  for (const sel of state.selections) {
    const members = sel.members.get(after.id);
    if (!members) continue;
    const remapped = remapKeySet(members);
    if (remapped.size > 0) sel.members.set(after.id, remapped);
    else sel.members.delete(after.id);
  }
}

function commitReplacement(ctx: CommandContext, obj: DomainObject, parsed: { object: DomainObject }) {
  const index = ctx.state.objects.findIndex((candidate) => candidate.id === obj.id);
  if (index < 0) throw new Error(`Object '${obj.name}' disappeared while applying a TMol structure.`);
  ctx.state.objects[index] = parsed.object;
  remapPerAtomKeys(ctx.state, obj, parsed.object);
  return parsed.object;
}

async function replaceObjectSource(
  ctx: CommandContext,
  obj: DomainObject,
  text: string,
  format: 'pdb' | 'mmcif',
): Promise<DomainObject> {
  return commitReplacement(ctx, obj, await parseReplacement(ctx, obj, text, format));
}

/** Residue identities of an object, in the order the file declares them. */
function residueIdentities(obj: DomainObject): string[] {
  const seen: string[] = [];
  const known = new Set<string>();
  for (const atom of obj.atoms) {
    if (known.has(atom.residueKey)) continue;
    known.add(atom.residueKey);
    seen.push(atom.residueKey);
  }
  return seen;
}

function residueNames(obj: DomainObject): Map<string, string> {
  const names = new Map<string, string>();
  for (const atom of obj.atoms) {
    if (!names.has(atom.residueKey)) names.set(atom.residueKey, atom.resn);
  }
  return names;
}

/**
 * The job ran on the structure that was on display when it started. A delete,
 * a reload or an edit that landed while it ran makes the result belong to a
 * structure the user is no longer looking at, so it is refused instead of
 * replacing newer work or filing numbers against the wrong revision.
 */
async function assertInputStillOnDisplay(
  ctx: CommandContext,
  command: string,
  obj: DomainObject,
  digest: string,
): Promise<void> {
  // The transaction's working copy is a private clone: another commit that
  // landed while the job ran (a `delete`, a click, a load) is invisible in
  // `ctx.state`, so the session's commit epoch is the only way to see it.
  if (ctx.isStale()) {
    throw new Error(`${command}: the scene changed while the job ran; nothing was changed. Run the job again.`);
  }
  const live = ctx.state.objects.find((candidate) => candidate.id === obj.id);
  if (!live) {
    throw new Error(`${command}: '${obj.name}' was deleted while the job ran; nothing was changed.`);
  }
  if (live.revision !== obj.revision) {
    throw new Error(
      `${command}: '${obj.name}' changed while the job ran (revision ${obj.revision} is now ${live.revision}); nothing was changed. Run the job again.`,
    );
  }
  if ((await sha256Hex(structureForJob(live).text)) !== digest) {
    throw new Error(
      `${command}: '${obj.name}' was edited while the job ran; nothing was changed. Run the job again.`,
    );
  }
}

/** Captures the input as v1 the first time an object takes part in a job. */
async function ensureHistory(obj: DomainObject): Promise<TmolRevisionHistory> {
  const existing = useTmolStore.getState().revisions[obj.id];
  // A history describes the structure it was started from. When the object was
  // changed outside the tool — reloaded, edited by another command — its
  // current revision is no longer the text on display, and filing a new result
  // under it would bind that result to a structure nobody is looking at.
  if (existing && currentRevision(existing)?.text === obj.sourceText) return existing;
  const format = obj.format === 'mmcif' ? 'mmcif' : 'pdb';
  const text = obj.sourceText;
  const base: NewRevisionInput = {
    label: 'Input',
    operation: 'input',
    jobId: null,
    sha256: await sha256Hex(text),
    verified: true,
    text,
    format,
  };
  const history = createHistory(obj.id, obj.name, base);
  useTmolStore.getState().setRevisions(obj.id, history);
  return history;
}

interface PushedResults {
  ids: string[];
  activeId: string | null;
}

function pushResults(
  ctx: CommandContext,
  action: TmolActionId,
  obj: DomainObject,
  result: TmolJobResult,
  warnings: string[],
): PushedResults {
  const title = `TMol ${ACTION_LABEL[action].toLowerCase()}`;
  const total = result.totalScore;
  const subtitle = `${result.scoreFunction}${total !== null ? ` total ${formatScore(total)}` : ''} · ${obj.name}`;
  const ids: string[] = [];
  let activeId: string | null = null;
  const byResidue = residueMembers(obj);
  const algorithmVersion = useTmolStore.getState().capabilities?.version ?? 'unknown';
  // Every table records the operation the provider actually ran, so an export
  // never claims a repack was a score.
  const operation = result.operation ?? ACTION_OPERATION[action];

  if (result.terms.length > 0) {
    const columns: ResultColumn[] = [
      { key: 'term', label: 'Term' },
      { key: 'value', label: 'Value', align: 'right' },
      { key: 'weight', label: 'Weight', align: 'right' },
    ];
    const rows = result.terms.map((term) => ({
      values: {
        term: term.name,
        value: round(term.value, 3),
        weight: term.weight === null ? '—' : round(term.weight, 3),
      },
      members: new Map() as AtomSelection,
    }));
    const termsResult = makeResult(ctx.state, {
      tool: 'tmol',
      title,
      subtitle,
      columns,
      rows,
      warnings,
      canSaveSelection: false,
      canShowSticks: false,
      parameters: { action, operation },
      units: ['REU'],
      algorithm: 'tmol',
      algorithmVersion,
      inputObjectIds: [obj.id],
      idPrefix: 'tmol',
    });
    addResult(ctx.state, termsResult);
    ids.push(termsResult.id);
    activeId = termsResult.id;
  }

  if (result.residues.length > 0) {
    const residues = result.residues.slice(0, TMOL_MAX_RESIDUE_ROWS);
    if (result.residues.length > residues.length) {
      warnings.push(
        `Showing the first ${residues.length} of ${result.residues.length} scored residues.`,
      );
    }
    const columns: ResultColumn[] = [
      { key: 'residue', label: 'Residue' },
      { key: 'chain', label: 'Chain' },
      { key: 'score', label: 'Score', align: 'right' },
    ];
    let matched = 0;
    const rows = residues.map((residue) => {
      let keys = byResidue.get(residueColorKey(residue.chain, residue.resi));
      if (!keys && residue.authChain !== undefined && residue.authSeq !== undefined) {
        // A CIF with only partial author numbering is scored on label numbering,
        // while the displayed atoms still carry their author chain/sequence.
        const authKey = residueColorKey(
          residue.authChain,
          normalizeResi(residue.authSeq, residue.insCode ?? ''),
        );
        keys = byResidue.get(authKey);
      }
      keys ??= [];
      if (keys.length > 0) matched += 1;
      return {
        values: {
          residue: `${residue.resn || 'UNK'} ${residue.resi}`,
          chain: residue.chain || '—',
          score: round(residue.score, 3),
        },
        members: selectionFor(obj, keys),
      };
    });
    if (matched === 0) {
      warnings.push('No scored residue matched an atom of this object; run the job on the same structure again.');
    }
    const residueResult = makeResult(ctx.state, {
      tool: 'tmol',
      title: `${title} · residues`,
      subtitle: `${rows.length} residue${rows.length === 1 ? '' : 's'} · ${obj.name}`,
      columns,
      rows,
      warnings,
      canExportCsv: true,
      canSaveSelection: true,
      canShowSticks: true,
      parameters: { action, operation },
      units: ['REU'],
      algorithm: 'tmol',
      algorithmVersion,
      inputObjectIds: [obj.id],
      idPrefix: 'tmol',
    });
    addResult(ctx.state, residueResult);
    ids.push(residueResult.id);
    activeId = residueResult.id;
  }

  if (result.pairs.length > 0) {
    const columns: ResultColumn[] = [
      { key: 'first', label: 'Residue' },
      { key: 'second', label: 'Partner' },
      { key: 'score', label: 'Score', align: 'right' },
    ];
    const rows = result.pairs.map((pair) => {
      const keys = [
        ...(byResidue.get(residueColorKey(pair.a.chain, pair.a.resi)) ?? []),
        ...(byResidue.get(residueColorKey(pair.b.chain, pair.b.resi)) ?? []),
      ];
      return {
        values: {
          first: `${pair.a.resn || 'UNK'} ${pair.a.chain}:${pair.a.resi}`,
          second: `${pair.b.resn || 'UNK'} ${pair.b.chain}:${pair.b.resi}`,
          score: round(pair.score, 3),
        },
        members: selectionFor(obj, keys),
      };
    });
    const pairResult = makeResult(ctx.state, {
      tool: 'tmol',
      title: `${title} · pairs`,
      subtitle: `${rows.length} residue pair${rows.length === 1 ? '' : 's'} · ${obj.name}`,
      columns,
      rows,
      warnings: [],
      parameters: { action, operation },
      units: ['REU'],
      algorithm: 'tmol',
      algorithmVersion,
      inputObjectIds: [obj.id],
      idPrefix: 'tmol',
    });
    addResult(ctx.state, pairResult);
    ids.push(pairResult.id);
  }

  return { ids, activeId };
}

async function runAction(
  ctx: CommandContext,
  action: TmolActionId,
  rest: string[],
  attachedId?: string,
): Promise<CommandRunResult> {
  const command = `tmol ${action}`;
  // With nothing configured the tool says so before anything else, so a
  // malformed line never hides the one fact the user needs.
  requireBackendUrl();
  const parsed = splitTmolArgs(rest, command);
  const params = readTmolParams(parsed.options, action, command);
  const obj = resolveObject(ctx, parsed.object, command);

  if (obj.atoms.length > TMOL_MAX_ATOMS) {
    throw new Error(
      `${command}: '${obj.name}' has ${obj.atoms.length} atoms; the backend accepts at most ${TMOL_MAX_ATOMS}.`,
    );
  }
  const input = structureForJob(obj);
  const inputDigest = await sha256Hex(input.text);

  const caps = await requireCapabilities();
  if (caps.operations.length && !caps.operations.includes(ACTION_OPERATION[action])) {
    throw new Error('Unsupported provider operation: ' + action);
  }
  const history = await ensureHistory(obj);
  const task = buildTmolTask({
    action,
    structure: input.text,
    inputFormat: input.format,
    settings: params.settings,
    // Without an explicit format the artifact follows the input, so an mmCIF
    // structure is not silently downgraded to PDB numbering.
    outputFormat: params.outputFormat ?? input.format,
    residues: params.residues,
    repackAll: params.repackAll,
    substitutions: params.substitutions,
  });

  const store = useTmolStore.getState();
  if (store.job && store.job.jobId !== attachedId) throw new Error('Another TMol job is active');
  const controller = new AbortController();
  registerTmolJobCancel(() => controller.abort());
  store.setJob({
    action,
    objectId: obj.id,
    jobId: null,
    state: 'queued',
    progress: null,
    message: null,
  });

  // The job guard and the cancel hook are held until the command has finished
  // committing (or failed): nothing else may start a TMol job while this one
  // is still writing its result back.
  try {
    let outcome;
    try {
      if (attachedId) {
        const status = await makeClient().status(attachedId, 0);
        if (status.jobId !== attachedId || status.state !== 'succeeded' || !status.result?.inputSha256) {
          throw new Error('Expected a completed Score job with an input digest');
        }
        outcome = { jobId: attachedId, status };
      } else outcome = await makeClient().execute(task, {
        signal: controller.signal,
        idempotencyKey: params.idempotencyKey ?? undefined,
        onJobId: (jobId) => {
          useTmolStore.getState().setJob({
            action,
            objectId: obj.id,
            jobId,
            state: 'queued',
            progress: null,
            message: null,
          });
        },
        onProgress: (status) => {
          useTmolStore.getState().setJob({
            action,
            objectId: obj.id,
            jobId: status.jobId,
            state: status.state,
            progress: status.progress,
            message: status.message ?? status.error,
          });
        },
      });
      const hash = outcome.status.result?.inputSha256;
      if (!hash) throw new Error('The provider reported no input digest');
      if (hash !== inputDigest) throw new Error('Score input mismatch: the job ran on a different structure');
    } catch (error) {
      if (error instanceof TmolIntegrityError) throw error;
      throw new Error(`${command}: ${errorText(error)}`);
    }

    const result = outcome.status.result;
    if (!result) throw new Error(`${command}: the job finished without a result payload.`);
    // The result is only read as the answer to the job that was asked for: the
    // operation the provider reports must be the one that was submitted, and the
    // format it read must be the one the structure left the app in.
    if (result.operation !== task.operation) {
      throw new Error(
        `${command}: the provider reported operation '${result.operation ?? 'none'}' for a '${task.operation}' job; nothing was changed.`,
      );
    }
    if (result.inputFormat && result.inputFormat !== input.format) {
      throw new Error(
        `${command}: the provider read the structure as '${result.inputFormat}' instead of '${input.format}'; nothing was changed.`,
      );
    }
    // Everything above ran on the structure captured before the job. A delete, a
    // reload or an edit that landed while it ran makes the answer belong to a
    // structure the user is no longer looking at.
    await assertInputStillOnDisplay(ctx, command, obj, inputDigest);

    const warnings: string[] = [];
    // Heterogeneous scores carry their coverage scope so a table never reads
    // like a solvent-inclusive or association-thermodynamic quantity.
    if (result.scoreCaveat) warnings.push(result.scoreCaveat);
    else if (result.scoreScope) warnings.push(HETEROGENEOUS_SCORE_CAVEAT);
    if (result.energyCoverage?.note && result.energyCoverage.note !== result.scoreCaveat) {
      warnings.push(result.energyCoverage.note);
    }
    let shownObject = obj;
    let nextHistory: TmolRevisionHistory | null = null;

    if (isTmolEditAction(action)) {
      // The provider judges whether the artifact still maps onto the caller's
      // residues; without a verdict, or with an unsafe one, the scene stays put.
      const writeback = result.writeback;
      if (!writeback || !writeback.safe) {
        throw new Error(
          `${command}: the provider refused to write the result back (${
            writeback?.reason ?? 'no verdict'
          }); nothing was changed.`,
        );
      }
      warnings.push(...writeback.notes);
      const artifact =
        result.artifacts.find((entry) => /\.(pdb|cif)$/i.test(entry.name)) ?? result.artifacts[0];
      if (!artifact) {
        throw new Error(
          `${command}: the job returned no final structure, so nothing was changed.`,
        );
      }
      // The download is part of the job: cancelling it must not leave the edit
      // waiting on a body that never arrives.
      const { text, sha256 } = await makeClient().artifact(
        outcome.jobId,
        artifact.name,
        artifact.sha256,
        controller.signal,
      );
      const format = /\.cif$/i.test(artifact.name) ? 'mmcif' : 'pdb';
      const parsed = await parseReplacement(ctx, obj, text, format);
      // The bytes are the right bytes; they still have to be the right structure.
      // The artifact may only replace the object it was computed from, so the
      // residues must be the caller's residues in the caller's order, and every
      // requested substitution must be the residue that was built.
      const before = residueIdentities(obj);
      const after = residueIdentities(parsed.object);
      if (before.length !== after.length || before.some((identity, index) => identity !== after[index])) {
        throw new Error(
          `${command}: the returned structure does not map onto '${obj.name}' (${before.length} residue${before.length === 1 ? '' : 's'} in, ${after.length} out); nothing was changed.`,
        );
      }
      const built = residueNames(parsed.object);
      for (const substitution of params.substitutions) {
        const identity = residueColorKey(substitution.chain, substitution.resi);
        const name = built.get(identity);
        if (!name || name.toUpperCase() !== substitution.to.toUpperCase()) {
          throw new Error(
            `${command}: the returned structure has ${name ?? 'no residue'} at ${substitution.chain}:${substitution.resi}, expected ${substitution.to}; nothing was changed.`,
          );
        }
      }
      await assertInputStillOnDisplay(ctx, command, obj, inputDigest);
      shownObject = commitReplacement(ctx, obj, parsed);
      // Committed to the tool history only once the whole command succeeds, so a
      // later failure rolls the domain back without leaving a phantom revision.
      nextHistory = appendRevision(history, {
        label: ACTION_LABEL[action],
        operation: task.operation,
        jobId: outcome.jobId,
        sha256,
        verified: true,
        text,
        format,
      });
    }

    const pushed = pushResults(ctx, action, shownObject, result, warnings);
    if (nextHistory) useTmolStore.getState().setRevisions(obj.id, nextHistory);
    const revision = currentRevision(nextHistory ?? history);
    // The result is filed under the revision now on display and carries the whole
    // payload, so the analysis views and a later comparison read the numbers of
    // the structure the user is looking at.
    const snapshot: TmolScoreSnapshot = {
      jobId: outcome.jobId,
      objectId: shownObject.id,
      revision: shownObject.revision,
      revisionIndex: revision?.index ?? null,
      scoreFunction: result.scoreFunction,
      totalScore: result.totalScore,
      residues: result.residues,
      result,
    };
    useTmolStore.getState().setScores(shownObject.id, snapshot);
    if (revision) useTmolStore.getState().setResult(obj.id, revision.index, snapshot);
    if (pushed.activeId) ctx.setActiveResult(pushed.activeId);
    ctx.markChanged();

    const parts = [
      `TMol ${ACTION_LABEL[action].toLowerCase()} on '${obj.name}': ${result.scoreFunction} total ${formatScore(result.totalScore)}`,
      `${result.residues.length} residue${result.residues.length === 1 ? '' : 's'} scored`,
    ];
    if (isTmolEditAction(action) && revision) {
      parts.push(`showing v${revision.index} (SHA-256 verified)`);
    }
    return {
      status: 'ok',
      message: `${parts.join(', ')}.`,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  } finally {
    // Whatever happens to the job or to the writeback, the tool has to be
    // usable again: the panel gates every action on `job === null` and the
    // cancel hook must not outlive the job it aborts.
    registerTmolJobCancel(null);
    useTmolStore.getState().setJob(null);
  }
}

async function runInspect(ctx: CommandContext, rest: string[]): Promise<CommandRunResult> {
  const command = 'tmol inspect';
  requireBackendUrl();
  const parsed = splitTmolArgs(rest, command);
  readTmolParams(parsed.options, 'inspect', command);
  const obj = resolveObject(ctx, parsed.object, command);
  const input = structureForJob(obj);
  const report: TmolInspectReport = await makeClient().inspect(input.text, input.format);
  useTmolStore.getState().setInspect(obj.id, report);

  const warnings = [...report.warnings];
  if (obj.atoms.length > TMOL_MAX_ATOMS) {
    warnings.push(`'${obj.name}' has ${obj.atoms.length} atoms; the backend accepts at most ${TMOL_MAX_ATOMS}.`);
  }
  const summary = `${obj.name}: ${report.atomCount || obj.atoms.length} atoms, ${
    report.residueCount || obj.residueCount
  } residues${report.chains.length > 0 ? `, ${report.chains.length} chain${report.chains.length === 1 ? '' : 's'}` : ''}`;
  if (!report.ok) {
    warnings.push(...report.blockers);
    return {
      status: 'ok',
      message: `${summary} — blocked: ${report.blockers.join(' ') || 'the backend refused this structure.'}`,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }
  return {
    status: 'ok',
    message: `${summary} — ready for TMol jobs.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

async function runCapabilities(): Promise<CommandRunResult> {
  const url = requireBackendUrl();
  const capabilities = await makeClient().capabilities();
  useTmolStore.getState().setCapabilities(capabilities, null);
  const operations = capabilities.operations.length > 0 ? capabilities.operations.join(', ') : 'none reported';
  return {
    status: 'ok',
    message: `TMol backend ${url}: version ${capabilities.version}, ${capabilities.platform}, device ${capabilities.tmol_device}. Operations: ${operations}.`,
  };
}

async function runBackend(rest: string[]): Promise<CommandRunResult> {
  const raw = rest.length > 0 ? argText(rest[0]) : null;
  const store = useTmolStore.getState();
  if (raw === null) {
    return {
      status: 'ok',
      message: store.backendUrl
        ? `TMol backend: ${store.backendUrl}.`
        : 'No TMol backend configured.',
    };
  }
  if (/^(off|clear|none)$/i.test(raw.trim())) {
    store.setBackendUrl('');
    return { status: 'ok', message: 'TMol backend cleared; the tool is inert until one is configured.' };
  }
  const normalized = normalizeBackendUrl(raw);
  if (!normalized) {
    throw new Error(`tmol backend: '${raw}' is not an http(s) URL.`);
  }
  store.setBackendUrl(normalized);
  await useTmolStore.getState().checkCapabilities();
  const next = useTmolStore.getState();
  if (next.capabilityState === 'error') {
    throw new Error(`tmol backend: ${normalized} did not answer: ${next.capabilityError ?? 'unknown error'}`);
  }
  return {
    status: 'ok',
    message: `TMol backend set to ${normalized} (version ${next.capabilities?.version ?? 'unknown'}).`,
  };
}

function runCancel(): CommandRunResult {
  if (!cancelActiveTmolJob()) {
    return { status: 'noop', message: 'No TMol job is running.' };
  }
  return { status: 'ok', message: 'Cancelling the TMol job…' };
}

interface BatchRow {
  object: DomainObject;
  ok: boolean;
  error: string | null;
  totalScore: number | null;
  device: string | null;
  computeMs: number | null;
  peakRssBytes: number | null;
}

/**
 * `tmol batch` — one operation over several inputs, sized by the provider's
 * limits and by an optional atom budget.
 *
 * Identical structures share one digest, so they are planned (and computed)
 * once and every position that repeats them is reported against that result.
 * An input over the provider's atom limit is named instead of submitted, and a
 * digest the provider reports for an input must match the bytes that left the
 * app, otherwise nothing is reported as a result.
 */
async function runBatch(ctx: CommandContext, rest: string[]): Promise<CommandRunResult> {
  const command = 'tmol batch';
  requireBackendUrl();
  const parsed = splitTmolMultiArgs(rest, command);
  const params = readTmolBatchParams(parsed.options, command);
  const names =
    parsed.objects.length > 0 ? parsed.objects : ctx.state.objects.map((obj) => obj.name);
  if (names.length === 0) throw new Error(`${command}: no structure loaded.`);
  const objects = names.map((name) => resolveObject(ctx, name, command));

  const caps = await requireCapabilities();
  // Only the two read-only operations are batched; see `readTmolBatchParams`.
  const operation = params.action === 'gradients' ? 'tmol.gradients' : 'tmol.score';
  if (caps.operations.length && !caps.operations.includes(operation)) {
    throw new Error(`Unsupported provider operation: ${params.action}`);
  }

  const candidates = [];
  for (const obj of objects) {
    const input = structureForJob(obj);
    candidates.push({
      key: await sha256Hex(input.text),
      atoms: obj.atoms.length,
      object: obj,
      input,
    });
  }
  const limits = {
    maxBatch: caps.maxBatch ?? 16,
    maxAtoms: caps.maxAtoms ?? TMOL_MAX_ATOMS,
    maxAtomsPerBatch: params.atomsBudget,
  };
  const plan = planBatches(candidates, limits);
  const warnings: string[] = [];
  const rows: BatchRow[] = objects.map((obj) => ({
    object: obj,
    ok: false,
    error: 'not submitted',
    totalScore: null,
    device: null,
    computeMs: null,
    peakRssBytes: null,
  }));
  for (const entry of plan.oversized) {
    for (const position of entry.positions) {
      rows[position].error = `too large: ${entry.item.atoms} atoms, the backend accepts at most ${limits.maxAtoms}`;
    }
  }
  if (plan.oversized.length > 0) {
    warnings.push(
      `${plan.oversized.length} input${plan.oversized.length === 1 ? ' was' : 's were'} over the atom limit and never left the app.`,
    );
  }
  if (plan.duplicates > 0) {
    warnings.push(
      `${plan.duplicates} input${plan.duplicates === 1 ? '' : 's'} repeated an earlier structure and ${plan.duplicates === 1 ? 'was' : 'were'} computed once.`,
    );
  }
  if (plan.batches.length === 0) {
    return { status: 'noop', message: `${command}: nothing to submit.`, warnings };
  }

  const store = useTmolStore.getState();
  if (store.job) throw new Error('Another TMol job is active');
  const controller = new AbortController();
  registerTmolJobCancel(() => controller.abort());
  store.setJob({
    action: params.action,
    objectId: objects[0].id,
    jobId: null,
    state: 'queued',
    progress: null,
    message: null,
  });

  const client = makeClient();
  let jobs = 0;
  // Nothing is filed until every input of every job has verified: a batch that
  // refuses a later input must leave the store exactly as it found it.
  const filed: { objectId: string; revisionIndex: number | null; snapshot: TmolScoreSnapshot }[] = [];
  // The job guard and the cancel hook are held until the table is in the
  // domain: nothing else may start a TMol job while this one is committing.
  try {
    try {
      for (const batch of plan.batches) {
        const task: TmolBatchTask = {
          operation: 'tmol.batch',
          batch_operation: operation,
          seed: params.seed,
          output_format: params.outputFormat ?? batch[0].item.input.format,
          inputs: batch.map((entry) => ({
            structure: entry.item.input.text,
            input_format: entry.item.input.format,
          })),
        };
        const outcome = await client.executeBatch(task, {
          signal: controller.signal,
          // One key per job: the same key on two different inputs is a conflict.
          idempotencyKey: params.idempotencyKey ? `${params.idempotencyKey}:${jobs}` : undefined,
          onJobId: (jobId) => {
            useTmolStore.getState().setJob({
              action: params.action,
              objectId: objects[0].id,
              jobId,
              state: 'queued',
              progress: null,
              message: null,
            });
          },
        });
        jobs += 1;
        const reported = outcome.status.batch;
        if (!reported) throw new Error('the job finished without a batch payload');
        if (reported.batchOperation !== operation) {
          throw new Error(`the provider ran '${reported.batchOperation}' instead of '${operation}'`);
        }
        batch.forEach((entry, index) => {
          if (reported.inputsSha256[index] !== entry.item.key) {
            throw new Error(
              `Batch input ${index + 1} ran on a different structure (expected ${entry.item.key}, got ${reported.inputsSha256[index] ?? 'nothing'}).`,
            );
          }
          const row = reported.results[index];
          for (const position of entry.positions) {
            const target = rows[position];
            target.ok = row?.ok === true;
            target.error = row?.ok ? null : (row?.error ?? 'the provider reported no result for this input');
            target.totalScore = row?.result?.totalScore ?? null;
            target.device = row?.result?.device ?? null;
            target.computeMs = row?.result?.computeMs ?? null;
            target.peakRssBytes = row?.result?.peakRssBytes ?? null;
            if (row?.ok && row.result) {
              // A batch reads the structure on display, so when the object already
              // has a TMol history the result is filed under that revision too.
              const shown = currentRevision(useTmolStore.getState().revisions[target.object.id]);
              filed.push({
                objectId: target.object.id,
                revisionIndex: shown?.index ?? null,
                snapshot: {
                  jobId: outcome.jobId,
                  objectId: target.object.id,
                  revision: target.object.revision,
                  revisionIndex: shown?.index ?? null,
                  scoreFunction: row.result.scoreFunction,
                  totalScore: row.result.totalScore,
                  residues: row.result.residues,
                  result: row.result,
                },
              });
            }
          }
        });
      }
    } catch (error) {
      if (error instanceof TmolIntegrityError) throw error;
      throw new Error(`${command}: ${errorText(error)}`);
    }

    // Every input verified: the results are filed now, and not before.
    for (const entry of filed) {
      useTmolStore.getState().setScores(entry.objectId, entry.snapshot);
      if (entry.revisionIndex !== null) {
        useTmolStore.getState().setResult(entry.objectId, entry.revisionIndex, entry.snapshot);
      }
    }

    const columns: ResultColumn[] = [
      { key: 'input', label: 'Input' },
      { key: 'status', label: 'Status' },
      { key: 'total', label: 'Total', align: 'right' },
      { key: 'device', label: 'Device' },
      { key: 'compute', label: 'Compute (ms)', align: 'right' },
      { key: 'peak', label: 'Peak memory' },
    ];
    const table = makeResult(ctx.state, {
      tool: 'tmol',
      title: `TMol batch ${params.action}`,
      subtitle: `${rows.length} input${rows.length === 1 ? '' : 's'} · ${jobs} job${jobs === 1 ? '' : 's'}`,
      columns,
      rows: rows.map((row) => ({
        values: {
          input: row.object.name,
          status: row.ok ? 'ok' : (row.error ?? 'failed'),
          total: formatScore(row.totalScore),
          device: row.device ?? '—',
          // A batch reports its timings per job, not per input.
          compute: row.computeMs === null ? '—' : round(row.computeMs, 1),
          peak: formatBytes(row.peakRssBytes),
        },
        members: new Map() as AtomSelection,
      })),
      warnings,
      canExportCsv: true,
      canSaveSelection: false,
      canShowSticks: false,
      parameters: { action: params.action, operation },
      units: ['REU'],
      algorithm: 'tmol',
      algorithmVersion: caps.version,
      inputObjectIds: objects.map((obj) => obj.id),
      idPrefix: 'tmol-batch',
    });
    addResult(ctx.state, table);
    ctx.setActiveResult(table.id);
    ctx.markChanged();

    const succeeded = rows.filter((row) => row.ok).length;
    const failed = rows.length - succeeded;
    const parts = [
      `TMol batch ${params.action} on ${rows.length} input${rows.length === 1 ? '' : 's'}: ${succeeded} succeeded, ${failed} failed`,
      `${jobs} job${jobs === 1 ? '' : 's'}`,
    ];
    if (plan.duplicates > 0) parts.push(`${plan.duplicates} duplicate${plan.duplicates === 1 ? '' : 's'}`);
    return {
      status: 'ok',
      message: `${parts.join(', ')}.`,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  } finally {
    registerTmolJobCancel(null);
    useTmolStore.getState().setJob(null);
  }
}

/** `tmol jobs` — one page of the provider's own job history, newest first. */
async function runJobs(rest: string[]): Promise<CommandRunResult> {
  const command = 'tmol jobs';
  requireBackendUrl();
  const parsed = splitTmolMultiArgs(rest, command);
  if (parsed.objects.length > 0) {
    throw new Error(`${command}: name no object; the history belongs to the provider. Options: limit, offset, state.`);
  }
  const params = readTmolJobsParams(parsed.options, command);
  let page;
  try {
    page = await makeClient().jobs({
      limit: params.limit,
      offset: params.offset,
      ...(params.state ? { state: params.state } : {}),
    });
  } catch (error) {
    throw new Error(`${command}: ${errorText(error)}`);
  }
  const lines = page.jobs.map(
    (job) =>
      `${job.jobId} · ${job.state}${job.operation ? ` · ${job.operation}` : ''}${job.device ? ` · ${job.device}` : ''}${job.cacheHit ? ' · cache hit' : ''}${job.error ? ` · ${job.error}` : ''}`,
  );
  // The panel pages this history, so the page that was read is kept for it.
  useTmolStore.getState().setJobPage(page);
  return {
    status: 'ok',
    message: `TMol jobs ${page.offset + 1}–${page.offset + page.jobs.length} of ${page.total}:\n${lines.join('\n') || '(none)'}`,
  };
}

/**
 * `tmol compare` — the revision on display against another one, like for like.
 *
 * Both sides must carry a result for the same score function and the same
 * operation; a comparison that would mix methods is refused instead of being
 * shown on a scale that means nothing. `mode=controlled` refuses more: the
 * devices, seeds, versions, verified residue correspondence and numbering
 * authority must match too, while the default exploratory mode keeps the pair
 * and reports those differences. Rows tell a sequence change apart from a
 * conformational one, and the result always states that REU is not a free
 * energy. The Δ scale is fixed for the table, the panel and the second
 * viewport, so one colour means one magnitude everywhere.
 */
async function runCompare(ctx: CommandContext, rest: string[]): Promise<CommandRunResult> {
  const command = 'tmol compare';
  const parsed = splitTmolArgs(rest, command);
  const params = readTmolParams(parsed.options, 'compare', command);
  const obj = resolveObject(ctx, parsed.object, command);
  if (params.revision === null) {
    throw new Error(`${command}: give revision=<n>, e.g. "tmol compare, ${obj.name}, revision=1".`);
  }
  const history = useTmolStore.getState().revisions[obj.id];
  const base = currentRevision(history);
  if (!base) {
    throw new Error(`${command}: '${obj.name}' has no TMol revisions; run a job first.`);
  }
  if (params.revision === base.index) {
    throw new Error(`${command}: v${base.index} is the revision on display; name another one.`);
  }
  const kept = useTmolStore.getState().results;
  const left = kept[resultKey(obj.id, base.index)]?.result ?? null;
  const right = kept[resultKey(obj.id, params.revision)]?.result ?? null;
  if (!left) {
    throw new Error(
      `${command}: no result for v${base.index} (the revision on display); run a job on it first.`,
    );
  }
  if (!right) {
    throw new Error(`${command}: no result for v${params.revision}; run a job on that revision first.`);
  }
  const comparison = compareResults(left, right, { range: params.range, mode: params.mode });
  if (!comparison.comparable) {
    throw new Error(`${command}: not a like-for-like comparison. ${comparison.reasons.join(' ')}`);
  }

  const byResidue = residueMembers(obj);
  const columns: ResultColumn[] = [
    { key: 'residue', label: 'Residue' },
    { key: 'change', label: 'Change' },
    { key: 'base', label: `v${base.index}`, align: 'right' },
    { key: 'other', label: `v${params.revision}`, align: 'right' },
    { key: 'delta', label: 'Δ', align: 'right' },
  ];
  // A Δ over a renamed residue mixes a sequence change with a conformational
  // one, so every row says which it is.
  const changeOf = (row: TmolComparisonRow) =>
    row.kind === 'conformation' ? 'conformation'
      : row.kind === 'sequence' ? `sequence ${row.resnA} → ${row.resnB}`
        : row.kind;
  const warnings = [...comparison.notes, comparison.caveat];
  const table = makeResult(ctx.state, {
    tool: 'tmol',
    title: `TMol compare v${base.index} vs v${params.revision}`,
    subtitle: `${comparison.method.scoreFunction} · ${comparison.method.operation ?? 'operation unknown'} · ${comparison.mode} · Δ scale ±${comparison.range.toFixed(2)} · ${obj.name}`,
    columns,
    rows: comparison.rows.map((row) => ({
      values: {
        residue: row.label,
        change: changeOf(row),
        base: row.a === null ? '—' : round(row.a, 3),
        other: row.b === null ? '—' : round(row.b, 3),
        delta: row.delta === null ? '—' : round(row.delta, 3),
      },
      members: selectionFor(obj, byResidue.get(residueColorKey(row.chain, row.resi)) ?? []),
    })),
    warnings,
    canExportCsv: true,
    canSaveSelection: true,
    canShowSticks: true,
    parameters: {
      action: 'compare',
      operation: comparison.method.operation,
      mode: comparison.mode,
      base_revision: base.index,
      revision: params.revision,
      range: comparison.range,
    },
    units: ['REU'],
    algorithm: 'tmol',
    algorithmVersion: useTmolStore.getState().capabilities?.version ?? 'unknown',
    inputObjectIds: [obj.id],
    idPrefix: 'tmol-compare',
  });
  addResult(ctx.state, table);
  ctx.setActiveResult(table.id);
  ctx.markChanged();
  useTmolStore.getState().setCompare({
    objectId: obj.id,
    revision: params.revision,
    range: params.range,
    mode: params.mode,
  });

  return {
    status: 'ok',
    message: `Comparing v${base.index} with v${params.revision} of '${obj.name}' (${comparison.mode}): ${comparison.method.scoreFunction} total ${formatScore(comparison.totalA)} → ${formatScore(comparison.totalB)} (Δ ${formatScore(comparison.totalDelta)}), ${comparison.rows.length} residue${comparison.rows.length === 1 ? '' : 's'}, Δ scale ±${comparison.range.toFixed(2)}.`,
    warnings,
  };
}

async function runStep(
  ctx: CommandContext,
  verb: 'undo' | 'redo' | 'show',
  rest: string[],
): Promise<CommandRunResult> {
  const command = `tmol ${verb}`;
  const parsed = splitTmolArgs(rest, command);
  const params = readTmolParams(parsed.options, verb, command);
  const obj = resolveObject(ctx, parsed.object, command);
  const history = useTmolStore.getState().revisions[obj.id];
  if (!history) {
    return { status: 'noop', message: `No TMol revisions for '${obj.name}'.` };
  }

  // A history entry only describes the structure it was recorded for. When the
  // object was changed outside the tool (a reload, `h_add`, another command),
  // what is on display is no longer the revision the history points at, and
  // switching would silently discard that change.
  const shown = currentRevision(history);
  if (!shown || shown.text !== obj.sourceText) {
    throw new Error(
      `${command}: '${obj.name}' no longer shows a TMol revision (it was changed outside the tool), so switching revisions would discard that change. Run the job again to start a new history.`,
    );
  }

  let next: TmolRevisionHistory | null = null;
  if (verb === 'undo') {
    next = stepHistory(history, -1);
  } else if (verb === 'redo') {
    next = stepHistory(history, 1);
  } else {
    if (params.revision === null) {
      throw new Error(`${command}: give revision=<n>, e.g. "tmol show, ${obj.name}, revision=1".`);
    }
    const index = history.entries.findIndex((entry) => entry.index === params.revision);
    if (index < 0) {
      throw new Error(`${command}: '${obj.name}' has no revision v${params.revision}.`);
    }
    if (index === history.index) {
      return { status: 'noop', message: `v${params.revision} is already shown.` };
    }
    next = { ...history, index };
  }

  if (!next) {
    return { status: 'noop', message: `Nothing to ${verb} in the TMol history of '${obj.name}'.` };
  }
  const revision = next.entries[next.index];
  if (!(await verifyRevision(revision))) {
    throw new Error(
      `${command}: v${revision.index} no longer matches its SHA-256, so the scene was left unchanged.`,
    );
  }
  if (obj.superpose) {
    throw new Error(
      `${command}: '${obj.name}' carries a Superpose fit. Restore its coordinates before switching revisions.`,
    );
  }
  await replaceObjectSource(ctx, obj, revision.text, revision.format);
  useTmolStore.getState().setRevisions(obj.id, next);
  ctx.markChanged();
  return { status: 'ok', message: `Showing v${revision.index} (${revision.label}) of '${obj.name}'.` };
}

function runRevisions(ctx: CommandContext, rest: string[]): CommandRunResult {
  const command = 'tmol revisions';
  const parsed = splitTmolArgs(rest, command);
  readTmolParams(parsed.options, 'revisions', command);
  const obj = resolveObject(ctx, parsed.object, command);
  const history = useTmolStore.getState().revisions[obj.id];
  if (!history || history.entries.length === 0) {
    return { status: 'noop', message: `No TMol revisions for '${obj.name}'.` };
  }
  const lines: string[] = [];
  const walk = (nodes: ReturnType<typeof revisionTree>, depth: number) => {
    for (const node of nodes) {
      const shown = node.position === history.index ? ' (shown)' : '';
      lines.push(`${'  '.repeat(depth)}v${node.revision.index} ${node.revision.label}${shown}`);
      walk(node.children, depth + 1);
    }
  };
  walk(revisionTree(history), 0);
  return { status: 'ok', message: `${obj.name}:\n${lines.join('\n')}` };
}

function runColor(ctx: CommandContext, rest: string[]): CommandRunResult {
  const command = 'tmol color';
  // `off` is a flag, not the object name: it may appear before or after it.
  const trimmed = rest.map((arg) => arg.trim());
  const offIndex = trimmed.findIndex((arg) => /^(off|clear|none)$/i.test(arg));
  const off = offIndex >= 0;
  const parsed = splitTmolArgs(
    off ? trimmed.filter((_, index) => index !== offIndex) : trimmed,
    command,
  );
  const params = readTmolParams(parsed.options, 'color', command);
  const obj = resolveObject(ctx, parsed.object, command);
  const state = ctx.state;
  const store = useTmolStore.getState();

  if (off) {
    const previous = store.colorRestore[obj.id];
    if (!previous) {
      return { status: 'noop', message: `tmol color: no TMol colours to clear on '${obj.name}'.` };
    }
    const colors = state.colors.get(obj.id);
    let restored = 0;
    for (const [key, hex] of Object.entries(previous)) {
      if (!colors) break;
      if (hex === null) colors.delete(key);
      else colors.set(key, hex);
      restored += 1;
    }
    useTmolStore.getState().setColorRestore(obj.id, null);
    ctx.markChanged();
    return { status: 'ok', message: `Restored ${restored} atom colours on '${obj.name}'.` };
  }

  const snapshot = store.scores[obj.id];
  if (!snapshot) {
    throw new Error(`${command}: no TMol scores for '${obj.name}'. Run "tmol score, ${obj.name}" first.`);
  }
  if (snapshot.revision !== obj.revision) {
    throw new Error(
      `${command}: the scores for '${obj.name}' belong to an older revision. Run the job again.`,
    );
  }
  const { colors: residueColors, range, skipped } = buildResidueColorMap(snapshot.residues, params.range);
  const byResidue = residueMembers(obj);
  const existing = state.colors.get(obj.id);
  const previous: Record<string, string | null> = { ...(store.colorRestore[obj.id] ?? {}) };
  const target = ensureColors(state, obj.id);
  let painted = 0;
  let residues = 0;
  for (const [residueKey, hex] of residueColors) {
    const keys = byResidue.get(residueKey);
    if (!keys || keys.length === 0) continue;
    residues += 1;
    for (const key of keys) {
      if (!(key in previous)) previous[key] = existing?.get(key) ?? null;
      // Newest assignment last: overpaint layers are applied in map order.
      target.delete(key);
      target.set(key, hex);
      painted += 1;
    }
  }
  if (painted === 0) {
    throw new Error(`${command}: no scored residue matched an atom of '${obj.name}'.`);
  }
  useTmolStore.getState().setColorRestore(obj.id, previous);
  ctx.markChanged();

  const warnings: string[] = [];
  if (skipped > 0) warnings.push(`${skipped} residues had no usable score and were left uncoloured.`);
  const masks = state.masks.get(obj.id);
  const shown = masks ? Object.values(masks).some((keys) => keys.size > 0) : false;
  if (!shown) {
    warnings.push(`No representation is shown for '${obj.name}'; colours appear once you show one.`);
  }
  return {
    status: 'ok',
    message: `Coloured ${painted} atoms in ${residues} residues by TMol score (range ±${range.toFixed(2)}).`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

export const tmolHandler: CommandHandler = async (ctx, args) => {
  if (!tmolEnabled) throw new Error('TMol extension disabled');
  if (args.length === 0) throw new Error(`Usage: ${TMOL_USAGE}`);
  // The PyMOL parser splits on commas, leaving "score object" in field zero.
  const [, head, first] = /^(\S+)(?:\s+(.+))?$/.exec(args[0].trim()) ?? [];
  const verb = argText(head ?? '').toLowerCase();
  const rest = first ? [first, ...args.slice(1)] : args.slice(1);
  switch (verb) {
    case 'attach': {
      const id = argText(rest[0] ?? '');
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Expected tmol attach <job_id>');
      return runAction(ctx, 'score', rest.slice(1), id);
    }
    case 'score':
    case 'gradients':
    case 'repack':
    case 'minimize':
    case 'relax':
    case 'mutate':
      return runAction(ctx, verb as TmolActionId, rest);
    case 'inspect':
      return runInspect(ctx, rest);
    case 'batch':
      return runBatch(ctx, rest);
    case 'jobs':
      return runJobs(rest);
    case 'compare':
      return runCompare(ctx, rest);
    case 'capabilities':
      return runCapabilities();
    case 'backend':
      return runBackend(rest);
    case 'cancel':
      return runCancel();
    case 'undo':
      return runStep(ctx, 'undo', rest);
    case 'redo':
      return runStep(ctx, 'redo', rest);
    case 'show':
      return runStep(ctx, 'show', rest);
    case 'revisions':
      return runRevisions(ctx, rest);
    case 'color':
    case 'colour':
      return runColor(ctx, rest);
    default:
      throw new Error(`tmol: unknown verb '${argText(args[0])}'. Usage: ${TMOL_USAGE}`);
  }
};

/**
 * Registration payload. `src/commands/registry.ts` is owned by another agent:
 * add this spec to `COMMAND_SPECS` (and a row to docs/support-matrix.md) at
 * integration time.
 */
export const tmolCommandSpec: CommandSpec = {
  name: 'tmol',
  usage: TMOL_USAGE,
  summary:
    'Run Rosetta TMol jobs (score, gradients, repack, minimize, relax, mutate) on the MolStudio provider; an edit only replaces the displayed structure when the provider proves the residue mapping and the artifact passes a SHA-256 check.',
  compatibility: 'extension',
  phase: 'extension',
  details:
    'Verbs: score | gradients | repack | minimize | relax | mutate (run a job), batch (one score/gradients operation over several inputs, sized by the provider limits and an optional atoms budget), inspect (pre-flight), capabilities, backend <url>|off, cancel, undo | redo | show (verified revision history), revisions, color [range=<v>] | color off, jobs [limit, offset, state] (the provider job history), compare revision=<n> [range=<v>] (the revision on display against another one, refused unless both sides used the same method). Options: seed, residues, all, shell, space, iterations, repeats, mutations, format, idempotency, range, revision; batch also takes action=score|gradients and atoms=<n>. With no backend configured every verb reports that plainly and changes nothing.',
  handler: tmolHandler,
};
