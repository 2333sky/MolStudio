/**
 * `tmol` — Rosetta TMol energy/packing jobs against a MolBridge backend.
 *
 * Everything the tool does goes through the command layer, so each job is one
 * undo step, results land in the existing results panel, and colours are
 * written into the existing atom-colour state (no Mol* adapter changes).
 *
 * Trust rule: an edit (repack / minimize / mutate) only replaces the displayed
 * structure after the returned artifact hashes to the SHA-256 the backend
 * reported. A failed check leaves the scene exactly as it was.
 */

import { tmolEnabled } from '../../app/extensionHost';
import { ACTION_OPERATION } from '../../tmol/params';
import { addKeys, type AtomSelection, type AtomRecord } from '../../domain/atoms';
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
  readTmolParams,
  splitTmolArgs,
} from '../../tmol/params';
import { toPdbText } from '../../tmol/pdbText';
import {
  appendRevision,
  createHistory,
  currentRevision,
  stepHistory,
  verifyRevision,
  type NewRevisionInput,
} from '../../tmol/revisions';
import { useTmolStore } from '../../tmol/store';
import {
  isTmolEditAction,
  TMOL_MAX_ATOMS,
  TMOL_MAX_RESIDUE_ROWS,
  type TmolActionId,
  type TmolInspectReport,
  type TmolJobResult,
  type TmolRevisionHistory,
} from '../../tmol/types';

export const TMOL_USAGE =
  'tmol <score|repack|minimize|mutate|attach|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color> [object[, key=value ...]]';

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

/** The structure that leaves the app: original PDB text, or serialized atoms. */
function structureTextForJob(obj: DomainObject): string {
  if (!obj.superpose && obj.format === 'pdb') return obj.sourceText;
  return toPdbText(obj.atoms);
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
  if ((await sha256Hex(structureTextForJob(live))) !== digest) {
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
      parameters: { action, operation: 'tmol.score' },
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
      const keys = byResidue.get(residueColorKey(residue.chain, residue.resi)) ?? [];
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
      parameters: { action },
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
      parameters: { action },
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
  if (isTmolEditAction(action) && obj.superpose) {
    throw new Error(
      `${command}: '${obj.name}' carries a Superpose fit. Restore its coordinates before running an edit job.`,
    );
  }

  const caps = useTmolStore.getState().capabilities;
  if (caps?.operations.length && !caps.operations.includes(ACTION_OPERATION[action])) {
    throw new Error('Unsupported provider operation: ' + action);
  }
  if (action === 'score' && (obj.format !== 'pdb' || obj.superpose)) {
    throw new Error('Score requires an untransformed PDB input for exact identity mapping.');
  }
  const inputDigest = await sha256Hex(structureTextForJob(obj));
  const history = await ensureHistory(obj);
  const task = buildTmolTask({
    action,
    pdb: structureTextForJob(obj),
    settings: params.settings,
    outputFormat: params.outputFormat,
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

  try {
    let outcome;
    try {
      if (attachedId) {
        const status = await makeClient().status(attachedId, 0);
        if (status.jobId !== attachedId || status.state !== 'succeeded' || !status.result?.inputSha256) {
          throw new Error('Expected a completed Score job with an input digest');
        }
        outcome = { jobId: attachedId, status };
      } else {
        outcome = await makeClient().execute(task, {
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
      }
      const hash = outcome.status.result?.inputSha256;
      if (caps?.protocol === 'molstudio.score/1' && !hash) throw new Error('Missing Score input digest');
      if (hash && hash !== inputDigest) throw new Error('Score input mismatch');
    } catch (error) {
      if (error instanceof TmolIntegrityError) throw error;
      throw new Error(`${command}: ${errorText(error)}`);
    } finally {
      // The job is over either way: there is nothing left for Cancel to abort.
      registerTmolJobCancel(null);
    }

    const result = outcome.status.result;
    if (!result) throw new Error(`${command}: the job finished without a result payload.`);
    await assertInputStillOnDisplay(ctx, command, obj, inputDigest);
    const warnings: string[] = [];
    let shownObject = obj;
    let nextHistory: TmolRevisionHistory | null = null;

    if (isTmolEditAction(action)) {
      const artifact =
        result.artifacts.find((entry) => /\.(pdb|cif)$/i.test(entry.name)) ?? result.artifacts[0];
      if (!artifact) {
        throw new Error(
          `${command}: the job returned no final structure, so nothing was changed.`,
        );
      }
      const { text, sha256 } = await makeClient().artifact(outcome.jobId, artifact.name, artifact.sha256);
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
    useTmolStore.getState().setScores(shownObject.id, {
      jobId: outcome.jobId,
      objectId: shownObject.id,
      revision: shownObject.revision,
      scoreFunction: result.scoreFunction,
      totalScore: result.totalScore,
      residues: result.residues,
    });
    if (pushed.activeId) ctx.setActiveResult(pushed.activeId);
    ctx.markChanged();

    const revision = currentRevision(useTmolStore.getState().revisions[obj.id]);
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
  const report: TmolInspectReport = await makeClient().inspect(structureTextForJob(obj));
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
  const list = history.entries
    .map((entry, index) => `v${entry.index} ${entry.label}${index === history.index ? ' (shown)' : ''}`)
    .join(', ');
  return { status: 'ok', message: `${obj.name}: ${list}.` };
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
    case 'repack':
    case 'minimize':
    case 'mutate':
      return runAction(ctx, verb as TmolActionId, rest);
    case 'inspect':
      return runInspect(ctx, rest);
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
    'Run Rosetta TMol jobs (score, repack, minimize, mutate) on a MolBridge backend; an edit only replaces the displayed structure after its artifact passes a SHA-256 check.',
  compatibility: 'extension',
  phase: 'extension',
  details:
    'Verbs: score | repack | minimize | mutate (run a job), inspect (pre-flight), capabilities, backend <url>|off, cancel, undo | redo | show (verified revision history), revisions, color [range=<v>] | color off. Options: seed, shell, chi, space, iterations, mutations, format, idempotency, range, revision. With no backend configured every verb reports that plainly and changes nothing.',
  handler: tmolHandler,
};
