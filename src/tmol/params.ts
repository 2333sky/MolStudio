/**
 * Argument grammar of the `tmol` command: `tmol <verb> [object[, key=value …]]`.
 *
 * Kept out of the handler so the typed settings, the task shape and every
 * validation message can be unit-tested without a session.
 */

import type {
  TmolActionId,
  TmolOutputFormat,
  TmolSettings,
  TmolStructureRef,
  TmolSubstitution,
  TmolTask,
} from './types';

export const DEFAULT_TMOL_SEED = 1;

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

/** `A:25` or the compact `A25` → chain + residue identifier. */
export function parseResidueRef(raw: string): { chain: string; resi: string } | null {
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
  outputFormat: TmolOutputFormat;
  substitutions: TmolSubstitution[];
  /** Fixed symmetric colour range (`tmol color`); null means auto. */
  range: number | null;
  /** Revision number to display (`tmol show`); null means "not given". */
  revision: number | null;
  idempotencyKey: string | null;
  raw: Record<string, string>;
}

const SETTING_ALIASES: Record<string, string> = {
  seed: 'seed',
  shell: 'shell_angstrom',
  shell_angstrom: 'shell_angstrom',
  chi: 'chi_iterations',
  chi_iterations: 'chi_iterations',
  space: 'space',
  iterations: 'max_iterations',
  max_iterations: 'max_iterations',
  format: 'format',
  output_format: 'format',
  mutations: 'mutations',
  mutation: 'mutations',
  substitutions: 'mutations',
  range: 'range',
  revision: 'revision',
  idempotency: 'idempotency',
  idempotency_key: 'idempotency',
};

/** Which keys each verb accepts; anything else is a clear error, never a silent no-op. */
const APPLICABLE: Record<string, readonly string[]> = {
  score: ['seed', 'format', 'idempotency'],
  repack: ['seed', 'shell_angstrom', 'chi_iterations', 'format', 'idempotency'],
  minimize: ['seed', 'space', 'max_iterations', 'format', 'idempotency'],
  mutate: ['seed', 'shell_angstrom', 'chi_iterations', 'mutations', 'format', 'idempotency'],
  color: ['range'],
  show: ['revision'],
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

/** Reads and validates the typed settings of one verb. */
export function readTmolParams(
  options: Map<string, string>,
  verb: string,
  command = 'tmol',
): TmolParamValues {
  const applicable = APPLICABLE[verb] ?? [];
  const settings: TmolSettings = {};
  const raw: Record<string, string> = {};
  let outputFormat: TmolOutputFormat = 'pdb';
  let substitutions: TmolSubstitution[] = [];
  let range: number | null = null;
  let revision: number | null = null;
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
      case 'chi_iterations': {
        const chi = parseInteger(value, 'chi', command);
        if (chi < 1 || chi > 1000) {
          throw new Error(`${command}: chi must be between 1 and 1000 iterations (got ${chi}).`);
        }
        settings.chi_iterations = chi;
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

  return { settings, outputFormat, substitutions, range, revision, idempotencyKey, raw };
}

/** MolBridge operation behind each studio action. */
export const ACTION_OPERATION: Record<TmolActionId, string> = {
  score: 'tmol.score',
  repack: 'tmol.edit',
  minimize: 'tmol.minimize',
  mutate: 'tmol.edit',
};

export const ACTION_LABEL: Record<TmolActionId, string> = {
  score: 'Score',
  repack: 'Repack',
  minimize: 'Minimize',
  mutate: 'Mutate',
};

export interface BuildTaskInput {
  action: TmolActionId;
  pdb: TmolStructureRef;
  settings: TmolSettings;
  outputFormat: TmolOutputFormat;
  substitutions?: TmolSubstitution[];
}

/**
 * Flat task: `operation`, a `seed` on every task, the output format and the
 * structure (text or an artifact reference), plus only the settings that apply.
 */
export function buildTmolTask(input: BuildTaskInput): TmolTask {
  const task: TmolTask = {
    operation: ACTION_OPERATION[input.action],
    seed: input.settings.seed ?? DEFAULT_TMOL_SEED,
    output_format: input.outputFormat,
    pdb: input.pdb,
  };
  if (input.action === 'repack' || input.action === 'mutate') {
    if (input.settings.shell_angstrom !== undefined) task.shell_angstrom = input.settings.shell_angstrom;
    if (input.settings.chi_iterations !== undefined) task.chi_iterations = input.settings.chi_iterations;
  }
  if (input.action === 'minimize') {
    if (input.settings.space !== undefined) task.space = input.settings.space;
    if (input.settings.max_iterations !== undefined) task.max_iterations = input.settings.max_iterations;
  }
  if (input.action === 'mutate') {
    task.substitutions = input.substitutions ?? [];
  }
  return task;
}
