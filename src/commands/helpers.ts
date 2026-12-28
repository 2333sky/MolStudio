import { selectionSize, type AtomSelection } from '../domain/atoms';
import type { RepKind } from '../domain/types';
import { unquote } from './lexer';
import type { CommandContext } from './context';

/**
 * Canonical `h_add` usage string shared by the command registry, UI command
 * catalogue and handler usage errors. `n_terminus` policy is one of `auto`,
 * `force-terminal`, or `non-terminal`.
 */
export const H_ADD_USAGE = 'h_add [selection][, protonation=<rules>][, n_terminus=<policy>]';

/** Trim and remove one layer of outer quotes. */
export function argText(raw: string): string {
  return unquote(raw.trim());
}

export function parseFiniteNumber(raw: string, what: string): number {
  const text = argText(raw);
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text)) {
    throw new Error(`${what}: expected a number, got '${text}'.`);
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`${what}: expected a finite number, got '${text}'.`);
  return value;
}

const REP_ALIASES: Record<string, RepKind> = {
  cartoon: 'cartoon',
  sticks: 'sticks',
  stick: 'sticks',
  licorice: 'sticks',
  'ball-and-stick': 'sticks',
  'ball_stick': 'sticks',
  spheres: 'spheres',
  sphere: 'spheres',
  vdw: 'spheres',
  surface: 'surface',
  lines: 'lines',
  line: 'lines',
  wire: 'lines',
};

export function getRepKind(raw: string): RepKind {
  const key = argText(raw).toLowerCase();
  const kind = REP_ALIASES[key];
  if (!kind) {
    throw new Error(
      `Unsupported representation '${argText(raw)}'. Supported representations: cartoon, sticks, spheres, surface, lines.`,
    );
  }
  return kind;
}

export interface ResolvedTarget {
  selection: AtomSelection;
  label: string;
  explicit: boolean;
}

/** Resolve an optional target argument; when omitted defaults to `all`. */
export function resolveTarget(ctx: CommandContext, rawArg: string | undefined): ResolvedTarget {
  if (rawArg === undefined) {
    return { selection: ctx.resolveSelection('all'), label: 'all', explicit: false };
  }
  const label = argText(rawArg);
  if (!label) throw new Error('Missing selection expression.');
  const selection = ctx.resolveSelection(label);
  return { selection, label, explicit: true };
}

export function requireNonEmptyTarget(ctx: CommandContext, target: ResolvedTarget, command: string): void {
  if (selectionSize(target.selection) === 0) {
    if (target.explicit) throw new Error(`${command}: selection '${target.label}' matched no atoms.`);
    throw new Error(`${command}: no structure loaded.`);
  }
}

export const RESERVED_SELECTION_NAMES = new Set([
  'all', 'none', 'polymer', 'organic', 'solvent', 'protein', 'nucleic', 'inorganic', 'hetatm', 'hydro',
  'backbone', 'sidechain', 'chain', 'resi', 'resid', 'residue', 'resn', 'resname', 'name', 'elem', 'element',
  'object', 'obj', 'segi', 'alt', 'ss', 'id', 'b', 'q', 'byres', 'byresidue', 'br', 'bychain', 'bc', 'byobject', 'bo',
  'around', 'expand', 'within', 'near_to', 'nto', 'neighbor', 'nbr', 'bound_to', 'bto', 'and', 'or', 'not', 'sele',
  'selection', 'c', 'i', 'n', 'r', 'e', 'w', 'a', 's', 'x', 'y', 'z',
  // Words that are explicit parse errors in selections (or PyMOL keywords we
  // deliberately do not support) must not be saved as selection names.
  'bycalpha', 'bymolecule', 'bymol', 'byfragment', 'byring', 'bycell', 'extend', 'gap', 'beyond',
  'index', 'rank', 'pepseq', 'label', 'stereo', 'first', 'last', 'enabled', 'in', 'like', 'style', 'state',
]);

export function validateSelectionName(name: string): void {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(
      `Invalid selection name '${name}'. Use letters, digits and underscores, starting with a letter.`,
    );
  }
  if (RESERVED_SELECTION_NAMES.has(name.toLowerCase())) {
    throw new Error(`Invalid selection name '${name}': reserved selection keyword.`);
  }
}

export function formatAtomRef(atom: {
  chain: string;
  resn: string;
  resi: string;
  name: string;
}): string {
  return `${atom.chain || '-'}:${atom.resn}${atom.resi}:${atom.name}`;
}
