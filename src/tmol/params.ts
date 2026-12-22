/**
 * Argument grammar of the `tmol` command: `tmol <verb> [object[, key=value …]]`.
 *
 * Kept out of the handler so the typed settings, the task shape and every
 * validation message can be unit-tested without a session.
 */

import type {
  TmolActionId,
  TmolComparisonMode,
  TmolInputFormat,
  TmolJobState,
  TmolOperation,
  TmolOutputFormat,
  TmolResidueSelector,
  TmolSettings,
  TmolSubstitution,
  TmolTask,
} from './types';

export const DEFAULT_TMOL_SEED = 1;

/** States a provider may report for a job. */
export const TMOL_JOB_STATES: readonly TmolJobState[] = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
];

export interface ParsedTmolArgs {
  /** First positional argument, when it is not a `key=value` pair. */
  object: string | null;
  options: Map<string, string>;
}

/** Splits raw command arguments into one optional positional and key=value pairs. */
export function splitTmolArgs(args: string[], command = 'tmol'): ParsedTmolArgs {
  const options = new Map<string, string>();
  let object: string | null = null;
  for (const raw of args) {
    const text = raw.trim();
    if (!text) continue;
    const eq = text.indexOf('=');
    const looksLikePair = eq > 0 && !/^["']/.test(text);
    if (!looksLikePair) {
      if (object !== null) {
        throw new Error(`${command}: unexpected argument '${text}'. Use key=value pairs after the object.`);
      }
      object = text;
      continue;
    }
    const key = text.slice(0, eq).trim().toLowerCase();
    const value = text.slice(eq + 1).trim();
    if (!key) throw new Error(`${command}: missing a key before '=' in '${text}'.`);
    if (options.has(key)) throw new Error(`${command}: option '${key}' was given twice.`);
    options.set(key, value);
  }
  return { object, options };
}

export interface ParsedTmolMultiArgs {
  /** Every positional argument, in order; a batch names one input each. */
  objects: string[];
  options: Map<string, string>;
}

/** Same grammar as `splitTmolArgs`, but every positional names an input. */
export function splitTmolMultiArgs(args: string[], command = 'tmol'): ParsedTmolMultiArgs {
  const options = new Map<string, string>();
  const objects: string[] = [];
  for (const raw of args) {
    const text = raw.trim();
    if (!text) continue;
    const eq = text.indexOf('=');
    const looksLikePair = eq > 0 && !/^["']/.test(text);
    if (!looksLikePair) {
      objects.push(text);
      continue;
    }
    const key = text.slice(0, eq).trim().toLowerCase();
    const value = text.slice(eq + 1).trim();
    if (!key) throw new Error(`${command}: missing a key before '=' in '${text}'.`);
    if (options.has(key)) throw new Error(`${command}: option '${key}' was given twice.`);
    options.set(key, value);
  }
  return { objects, options };
}

/** Actions a batch may run; an edit is never batched (see `readTmolBatchParams`). */
export type TmolBatchAction = 'score' | 'gradients';

export interface TmolBatchParams {
  action: TmolBatchAction;
  seed: number;
  /** Artifact format; null means "follow each input's format". */
  outputFormat: TmolOutputFormat | null;
  /** Atoms one job may carry; a client policy, null means "no budget". */
  atomsBudget: number | null;
  idempotencyKey: string | null;
}

const BATCH_ALIASES: Record<string, string> = {
  action: 'action',
  operation: 'action',
  seed: 'seed',
  format: 'format',
  output_format: 'format',
  atoms: 'atoms',
  budget: 'atoms',
  max_atoms: 'atoms',
  idempotency: 'idempotency',
  idempotency_key: 'idempotency',
};

/**
 * Reads the options of `tmol batch`. An edit action is refused on purpose:
 * batching an edit would mean writing one artifact back per input, and that
 * write-back is a per-object decision this command does not make.
 */
export function readTmolBatchParams(
  options: Map<string, string>,
  command = 'tmol batch',
): TmolBatchParams {
  let action: TmolBatchAction = 'score';
  let seed = DEFAULT_TMOL_SEED;
  let outputFormat: TmolOutputFormat | null = null;
  let atomsBudget: number | null = null;
  let idempotencyKey: string | null = null;

  for (const [key, value] of options) {
    const canonical = BATCH_ALIASES[key];
    if (!canonical) {
      throw new Error(
        `${command}: unknown option '${key}'. Supported: ${Object.keys(BATCH_ALIASES).sort().join(', ')}.`,
      );
    }
    switch (canonical) {
      case 'action': {
        const text = value.trim().toLowerCase();
        if (text !== 'score' && text !== 'gradients') {
          throw new Error(
            `${command}: action must be score or gradients (got '${value}'); an edit is never batched because each artifact would need its own write-back.`,
          );
        }
        action = text;
        break;
      }
      case 'seed': {
        const parsed = parseInteger(value, 'seed', command);
        if (parsed < 0 || parsed > 0xffffffff) {
          throw new Error(`${command}: seed must be between 0 and 4294967295 (got ${parsed}).`);
        }
        seed = parsed;
        break;
      }
      case 'format': {
        const format = value.trim().toLowerCase();
        if (format !== 'pdb' && format !== 'cif') {
          throw new Error(`${command}: format must be pdb or cif (got '${value}').`);
        }
        outputFormat = format;
        break;
      }
      case 'atoms': {
        const parsed = parseInteger(value, 'atoms', command);
        if (parsed < 1) {
          throw new Error(`${command}: atoms must be 1 or greater (got ${parsed}).`);
        }
        atomsBudget = parsed;
        break;
      }
      case 'idempotency':
        idempotencyKey = value.trim() || null;
        break;
      default:
        break;
    }
  }

  return { action, seed, outputFormat, atomsBudget, idempotencyKey };
}

export interface TmolJobsParams {
  limit: number;
  offset: number;
  state: TmolJobState | null;
}

const JOBS_ALIASES: Record<string, string> = {
  limit: 'limit',
  offset: 'offset',
  state: 'state',
};

/** Reads the paging options of `tmol jobs`; the history belongs to the provider. */
export function readTmolJobsParams(
  options: Map<string, string>,
  command = 'tmol jobs',
): TmolJobsParams {
  let limit = 20;
  let offset = 0;
  let state: TmolJobState | null = null;

  for (const [key, value] of options) {
    const canonical = JOBS_ALIASES[key];
    if (!canonical) {
      throw new Error(
        `${command}: unknown option '${key}'. Supported: ${Object.keys(JOBS_ALIASES).sort().join(', ')}.`,
      );
    }
    if (canonical === 'limit') {
      const parsed = parseInteger(value, 'limit', command);
      if (parsed < 1 || parsed > 100) {
        throw new Error(`${command}: limit must be between 1 and 100 (got ${parsed}).`);
      }
      limit = parsed;
    } else if (canonical === 'offset') {
      const parsed = parseInteger(value, 'offset', command);
      if (parsed < 0) {
        throw new Error(`${command}: offset must be 0 or greater (got ${parsed}).`);
      }
      offset = parsed;
    } else {
      const text = value.trim().toLowerCase();
      if (!TMOL_JOB_STATES.includes(text as TmolJobState)) {
        throw new Error(
          `${command}: state must be one of ${TMOL_JOB_STATES.join(', ')} (got '${value}').`,
        );
      }
      state = text as TmolJobState;
    }
  }

  return { limit, offset, state };
}

const ONE_TO_THREE: Record<string, string> = {
  A: 'ALA', R: 'ARG', N: 'ASN', D: 'ASP', C: 'CYS', Q: 'GLN', E: 'GLU', G: 'GLY',
  H: 'HIS', I: 'ILE', L: 'LEU', K: 'LYS', M: 'MET', F: 'PHE', P: 'PRO', S: 'SER',
  T: 'THR', W: 'TRP', Y: 'TYR', V: 'VAL',
};

export function normalizeResidueName(raw: string, command = 'tmol'): string {
  const value = raw.trim().toUpperCase();
  if (value.length === 1) {
    const three = ONE_TO_THREE[value];
    if (!three) throw new Error(`${command}: unknown residue '${raw}'.`);
    return three;
  }
  if (value.length !== 3 || !/^[A-Z]{3}$/.test(value)) {
    throw new Error(`${command}: expected a three-letter residue name or a one-letter code, got '${raw}'.`);
  }
  return value;
}

/** `A:25`, `A:102A` or the compact `A25` → chain + residue identifier. */
export function parseResidueRef(raw: string): TmolResidueSelector | null {
  const text = raw.trim();
  if (!text) return null;
  if (text.includes(':')) {
    const [chain, resi] = text.split(':').map((part) => part.trim());
    if (!chain || !resi) return null;
    return { chain, resi };
  }
  const match = /^([A-Za-z])(-?\d+[A-Za-z]?)$/.exec(text);
  if (!match) return null;
  return { chain: match[1], resi: match[2] };
}

/** `[A:3, A:4]`, `A:3` or `A3`; an insertion code needs the explicit form. */
export function parseResidueRefs(raw: string, command = 'tmol'): TmolResidueSelector[] {
  const text = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  const parts = text
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error(`${command}: no residue given.`);
  return parts.map((part) => {
    const ref = parseResidueRef(part);
    if (!ref) {
      throw new Error(`${command}: residue '${part}' must look like chain:resi (e.g. A:25 or A:102A).`);
    }
    return ref;
  });
}

/**
 * `A:25:VAL`, `A:25:V` or the compact `A25V` / `A25VAL`. The compact form takes
 * a plain residue number; an insertion code needs the explicit form.
 */
export function parseSubstitution(raw: string, command = 'tmol'): TmolSubstitution {
  const text = raw.trim();
  if (!text) throw new Error(`${command}: empty substitution.`);
  if (text.includes(':')) {
    const parts = text.split(':');
    if (parts.length !== 3) {
      throw new Error(`${command}: substitution '${raw}' must look like chain:resi:to (e.g. A:25:VAL).`);
    }
    const [chain, resi, to] = parts.map((part) => part.trim());
    if (!chain || !resi) throw new Error(`${command}: substitution '${raw}' is missing a chain or residue number.`);
    return { chain, resi, to: normalizeResidueName(to, command) };
  }
  const match = /^([A-Za-z0-9])(-?\d+)([A-Za-z]{1,3})$/.exec(text);
  if (!match) {
    throw new Error(`${command}: substitution '${raw}' must look like chain:resi:to (e.g. A:25:VAL).`);
  }
  return { chain: match[1], resi: match[2], to: normalizeResidueName(match[3], command) };
}

/** `[A25V, B30L]`, `A25V` or `A:25:VAL`. */
export function parseSubstitutions(raw: string, command = 'tmol'): TmolSubstitution[] {
  const text = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
  const parts = text
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error(`${command}: no substitution given.`);
  return parts.map((part) => parseSubstitution(part, command));
}

export interface TmolParamValues {
  settings: TmolSettings;
  /** Artifact format; null means "follow the input format". */
  outputFormat: TmolOutputFormat | null;
  substitutions: TmolSubstitution[];
  /** Residues an edit is limited to; empty means the operation's own default. */
  residues: TmolResidueSelector[];
  repackAll: boolean;
  /** Fixed symmetric colour range (`tmol color`); null means auto. */
  range: number | null;
  /** Revision number to display (`tmol show`); null means "not given". */
  revision: number | null;
  /** How strictly `tmol compare` may compare two results. */
  mode: TmolComparisonMode;
  idempotencyKey: string | null;
  raw: Record<string, string>;
}

const SETTING_ALIASES: Record<string, string> = {
  seed: 'seed',
  shell: 'shell_angstrom',
  shell_angstrom: 'shell_angstrom',
  space: 'space',
  iterations: 'max_iterations',
  max_iterations: 'max_iterations',
  repeats: 'num_repeats',
  num_repeats: 'num_repeats',
  residues: 'residues',
  repack: 'residues',
  all: 'repack_all',
  repack_all: 'repack_all',
  format: 'format',
  output_format: 'format',
  mutations: 'mutations',
  mutation: 'mutations',
  substitutions: 'mutations',
  range: 'range',
  revision: 'revision',
  mode: 'mode',
  idempotency: 'idempotency',
  idempotency_key: 'idempotency',
};

/** Which keys each verb accepts; anything else is a clear error, never a silent no-op. */
const APPLICABLE: Record<string, readonly string[]> = {
  score: ['seed', 'format', 'idempotency'],
  gradients: ['seed', 'format', 'idempotency'],
  repack: ['seed', 'residues', 'repack_all', 'format', 'idempotency'],
  minimize: ['seed', 'residues', 'repack_all', 'space', 'max_iterations', 'format', 'idempotency'],
  relax: ['seed', 'residues', 'repack_all', 'max_iterations', 'num_repeats', 'format', 'idempotency'],
  mutate: ['seed', 'mutations', 'shell_angstrom', 'residues', 'repack_all', 'format', 'idempotency'],
  color: ['range'],
  show: ['revision'],
  compare: ['revision', 'range', 'mode'],
};

function parseNumber(raw: string, key: string, command: string): number {
  const text = raw.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`${command}: ${key} expects a number, got '${raw}'.`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`${command}: ${key} expects a finite number, got '${raw}'.`);
  return value;
}

function parseInteger(raw: string, key: string, command: string): number {
  const value = parseNumber(raw, key, command);
  if (!Number.isInteger(value)) throw new Error(`${command}: ${key} expects a whole number, got '${raw}'.`);
  return value;
}

function parseBoolean(raw: string, key: string, command: string): boolean {
  const text = raw.trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(text)) return true;
  if (['false', 'no', 'off', '0'].includes(text)) return false;
  throw new Error(`${command}: ${key} expects true or false, got '${raw}'.`);
}

/** Reads and validates the typed settings of one verb. */
export function readTmolParams(
  options: Map<string, string>,
  verb: string,
  command = 'tmol',
): TmolParamValues {
  const applicable = APPLICABLE[verb] ?? [];
  const settings: TmolSettings = {};
  const raw: Record<string, string> = {};
  let outputFormat: TmolOutputFormat | null = null;
  let substitutions: TmolSubstitution[] = [];
  let residues: TmolResidueSelector[] = [];
  let repackAll = false;
  let range: number | null = null;
  let revision: number | null = null;
  let mode: TmolComparisonMode = 'exploratory';
  let idempotencyKey: string | null = null;

  for (const [key, value] of options) {
    const canonical = SETTING_ALIASES[key];
    if (!canonical) {
      throw new Error(
        `${command}: unknown option '${key}'. Supported: ${Object.keys(SETTING_ALIASES).sort().join(', ')}.`,
      );
    }
    if (!applicable.includes(canonical)) {
      throw new Error(
        `${command}: option '${key}' does not apply to ${verb}. ${verb} accepts: ${applicable.join(', ') || 'no options'}.`,
      );
    }
    raw[canonical] = value;
    switch (canonical) {
      case 'seed': {
        const seed = parseInteger(value, 'seed', command);
        if (seed < 0 || seed > 0xffffffff) {
          throw new Error(`${command}: seed must be between 0 and 4294967295 (got ${seed}).`);
        }
        settings.seed = seed;
        break;
      }
      case 'shell_angstrom': {
        const shell = parseNumber(value, 'shell', command);
        if (shell < 0 || shell > 30) {
          throw new Error(`${command}: shell must be between 0 and 30 Å (got ${shell}).`);
        }
        settings.shell_angstrom = shell;
        break;
      }
      case 'max_iterations': {
        const iterations = parseInteger(value, 'iterations', command);
        if (iterations < 1 || iterations > 100000) {
          throw new Error(`${command}: iterations must be between 1 and 100000 (got ${iterations}).`);
        }
        settings.max_iterations = iterations;
        break;
      }
      case 'num_repeats': {
        const repeats = parseInteger(value, 'repeats', command);
        if (repeats < 1 || repeats > 8) {
          throw new Error(`${command}: repeats must be between 1 and 8 (got ${repeats}).`);
        }
        settings.num_repeats = repeats;
        break;
      }
      case 'space': {
        const space = value.trim().toLowerCase();
        if (space !== 'cartesian' && space !== 'chi') {
          throw new Error(`${command}: space must be cartesian or chi (got '${value}').`);
        }
        settings.space = space;
        break;
      }
      case 'format': {
        const format = value.trim().toLowerCase();
        if (format !== 'pdb' && format !== 'cif') {
          throw new Error(`${command}: format must be pdb or cif (got '${value}').`);
        }
        outputFormat = format;
        break;
      }
      case 'mutations':
        substitutions = parseSubstitutions(value, command);
        break;
      case 'residues':
        residues = parseResidueRefs(value, command);
        break;
      case 'repack_all':
        repackAll = parseBoolean(value, 'all', command);
        break;
      case 'range': {
        const value2 = parseNumber(value, 'range', command);
        if (value2 <= 0) throw new Error(`${command}: range must be greater than 0 (got ${value2}).`);
        range = value2;
        break;
      }
      case 'revision': {
        const value2 = parseInteger(value, 'revision', command);
        if (value2 < 1) throw new Error(`${command}: revision must be 1 or greater (got ${value2}).`);
        revision = value2;
        break;
      }
      case 'mode': {
        const text = value.trim().toLowerCase();
        if (text !== 'exploratory' && text !== 'controlled') {
          throw new Error(`${command}: mode must be exploratory or controlled (got '${value}').`);
        }
        mode = text;
        break;
      }
      case 'idempotency':
        idempotencyKey = value.trim() || null;
        break;
      default:
        break;
    }
  }

  if (verb === 'mutate' && substitutions.length === 0) {
    throw new Error(`${command}: give at least one substitution, e.g. mutations=A:25:VAL.`);
  }
  if (residues.length > 0 && repackAll) {
    throw new Error(`${command}: give either residues or all=true, not both.`);
  }
  if (verb === 'mutate' && settings.shell_angstrom !== undefined && (residues.length > 0 || repackAll)) {
    throw new Error(`${command}: give either shell or residues/all, not both.`);
  }

  return {
    settings,
    outputFormat,
    substitutions,
    residues,
    repackAll,
    range,
    revision,
    mode,
    idempotencyKey,
    raw,
  };
}

/** Provider operation behind each studio action. */
export const ACTION_OPERATION: Record<TmolActionId, TmolOperation> = {
  score: 'tmol.score',
  gradients: 'tmol.gradients',
  repack: 'tmol.repack',
  minimize: 'tmol.minimize',
  relax: 'tmol.relax',
  mutate: 'tmol.edit',
};

export const ACTION_LABEL: Record<TmolActionId, string> = {
  score: 'Score',
  gradients: 'Gradients',
  repack: 'Repack',
  minimize: 'Minimize',
  relax: 'Relax',
  mutate: 'Mutate',
};

export interface BuildTaskInput {
  action: TmolActionId;
  structure: string;
  inputFormat: TmolInputFormat;
  settings: TmolSettings;
  outputFormat: TmolOutputFormat;
  residues?: TmolResidueSelector[];
  repackAll?: boolean;
  substitutions?: TmolSubstitution[];
}

/**
 * Flat task: the operation, the structure with its input format, a `seed` on
 * every task, the artifact format, plus only the parameters that operation
 * accepts. The provider refuses a parameter that does not apply.
 */
export function buildTmolTask(input: BuildTaskInput): TmolTask {
  const task: TmolTask = {
    operation: ACTION_OPERATION[input.action],
    seed: input.settings.seed ?? DEFAULT_TMOL_SEED,
    structure: input.structure,
    input_format: input.inputFormat,
    output_format: input.outputFormat,
  };
  const residues = input.residues ?? [];
  const repackAll = input.repackAll ?? false;
  if (input.action === 'repack' || input.action === 'minimize' || input.action === 'relax') {
    if (residues.length > 0) task.repack = residues;
    else if (repackAll) task.repack_all = true;
  }
  if (input.action === 'minimize') {
    if (input.settings.space !== undefined) task.space = input.settings.space;
    if (input.settings.max_iterations !== undefined) task.max_iterations = input.settings.max_iterations;
  }
  if (input.action === 'relax') {
    if (input.settings.max_iterations !== undefined) task.max_iterations = input.settings.max_iterations;
    if (input.settings.num_repeats !== undefined) task.num_repeats = input.settings.num_repeats;
  }
  if (input.action === 'mutate') {
    task.replacements = input.substitutions ?? [];
    if (input.settings.shell_angstrom !== undefined) task.shell_angstrom = input.settings.shell_angstrom;
    if (residues.length > 0) task.repack = residues;
    else if (repackAll) task.repack_all = true;
  }
  return task;
}
