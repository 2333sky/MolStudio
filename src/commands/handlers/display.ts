import { emptySurfaceColoring, hasSurfaceLayers } from '../../domain/surfaceColoring';
import {
  cloneSelection,
  emptySelection,
  selectionSize,
  selectionSubtract,
  selectionsEqual,
  type AtomRecord,
  type AtomSelection,
} from '../../domain/atoms';
import {
  ensureColors,
  ensureLabels,
  ensureMask,
  findObject,
  findObjectByName,
  makeObjectId,
  nextId,
  removeObject,
  REP_KINDS,
  resolveColorHex,
  type DomainObject,
  type DomainState,
} from '../../domain/state';
import { residueOneLetter } from '../../domain/constants';
import {
  isLegacyLightingPresetId,
  syncGraphicsWithViewSettings,
} from '../../domain/graphicsSettings';
import {
  CHIMERAX_LIGHTING_KEYWORDS,
  LEGACY_GRAPHICS_PRESETS,
  applyGraphicsPreset,
  findGraphicsPreset,
  findLegacyGraphicsPreset,
  isPresetModified,
  type GraphicsPresetDefinition,
} from '../../graphics/presets';
import type { RepKind } from '../../domain/types';
import { hashText } from '../../domain/hash';
import { mergePreservedBonds } from '../../domain/bondMerge';
import { applyTransformToAtoms, atomPosition, invertTransform, transformPoint, type Mat3, type Vec3 } from '../../domain/rigid';
import {
  addHydrogensToSource,
  applyFormalChargesToSource,
  stripHydrogensFromSource,
  type SourceFormalChargeUpdate,
} from '../../domain/sourceTransform';
import { computeHydrogens, type NTerminusDecision, type NTerminusPolicy } from '../../tools/hydrogens';
import {
  assignProtonationStates,
  parseProtonationStateToken,
  type ProtonationDecision,
  type ResidueStateOverride,
} from '../../tools/protonation';
import { countSelectionResidues } from '../../selection/evaluate';
import { applyThemeColors, isColorTheme, type ColorTheme } from '../../tools/colorThemes';
import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import {
  argText,
  formatAtomRef,
  getRepKind,
  H_ADD_USAGE,
  parseFiniteNumber,
  requireNonEmptyTarget,
  RESERVED_SELECTION_NAMES,
  resolveTarget,
  validateSelectionName,
} from '../helpers';

function guardArgs(args: string[], min: number, max: number, usage: string): void {
  if (args.length < min || args.length > max) throw new Error(`Usage: ${usage}`);
}

/**
 * PyMOL representation names added after `getRepKind` was written. `getRepKind`
 * stays the source of truth for the original five; anything it rejects is
 * resolved here so `show ribbon` / `as dots` / `hide labels` work end to end.
 */
const EXTRA_REP_ALIASES: Record<string, RepKind> = {
  ribbon: 'ribbon',
  ribbons: 'ribbon',
  label: 'labels',
  labels: 'labels',
  dot: 'dots',
  dots: 'dots',
  mesh: 'mesh',
  meshes: 'mesh',
};

const SUPPORTED_REPS = 'cartoon, sticks, spheres, surface, lines, ribbon, labels, dots, mesh';

function resolveRepKind(raw: string): RepKind {
  const extra = EXTRA_REP_ALIASES[argText(raw).toLowerCase()];
  if (extra) return extra;
  try {
    return getRepKind(raw);
  } catch {
    throw new Error(
      `Unsupported representation '${argText(raw)}'. Supported representations: ${SUPPORTED_REPS}.`,
    );
  }
}

export const selectHandler: CommandHandler = (ctx, args) => {
  if (args.length < 1 || args.length > 2) throw new Error('Usage: select [name,] selection');
  let name: string;
  let exprText: string;
  if (args.length === 1) {
    name = 'sele';
    exprText = argText(args[0]);
  } else {
    name = argText(args[0]);
    exprText = argText(args[1]);
  }
  if (!name) throw new Error('Usage: select [name,] selection');
  if (!exprText) throw new Error('Usage: select [name,] selection');
  const state = ctx.state;
  const isCurrent = name.toLowerCase() === 'sele' || name.toLowerCase() === 'selection';
  if (!isCurrent) validateSelectionName(name);
  const members = ctx.resolveSelection(exprText);
  const count = selectionSize(members);
  const residues = countSelectionResidues(
    members,
    state.objects.map((o) => ({ id: o.id, name: o.name, atoms: o.atoms, byKey: o.byKey })),
  );
  const warnings = count === 0 ? [`Selection '${isCurrent ? '(sele)' : name}' matched no atoms.`] : undefined;
  if (isCurrent) {
    const same = selectionsEqual(state.currentSelection, members);
    const message = `Selection '(sele)': ${count} atoms in ${residues} residues.`;
    if (same) return { status: 'noop', message, warnings };
    state.currentSelection = cloneSelection(members);
    ctx.markChanged();
    return { status: 'ok', message, warnings };
  }
  const existing = state.selections.find((s) => s.name.toLowerCase() === name.toLowerCase());
  const message = `Selection '${name}': ${count} atoms in ${residues} residues.`;
  if (existing) {
    const sameDefinition = existing.expression === exprText && selectionsEqual(existing.members, members);
    if (sameDefinition && existing.name === name) return { status: 'noop', message, warnings };
    existing.name = name;
    existing.expression = exprText;
    existing.members = cloneSelection(members);
    existing.source = 'command';
    ctx.markChanged();
    return { status: 'ok', message, warnings };
  }
  state.selections.push({
    id: nextId(state, 'selection'),
    name,
    expression: exprText,
    source: 'command',
    members: cloneSelection(members),
    highlightEnabled: false,
  });
  ctx.markChanged();
  return { status: 'ok', message, warnings };
};

export const deselectHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 0, 1, 'deselect [selection]');
  const state = ctx.state;
  const before = cloneSelection(state.currentSelection);
  const removeAll = args.length === 0 || argText(args[0]).toLowerCase() === 'all';
  if (removeAll) {
    state.currentSelection = emptySelection();
  } else {
    const expr = argText(args[0]);
    if (!expr) throw new Error('Usage: deselect [selection]');
    const sel = ctx.resolveSelection(expr);
    state.currentSelection = selectionSubtract(state.currentSelection, sel);
  }
  if (selectionsEqual(before, state.currentSelection)) {
    return { status: 'noop', message: 'Nothing selected to deselect.' };
  }
  const removed = selectionSize(before) - selectionSize(state.currentSelection);
  const remaining = selectionSize(state.currentSelection);
  ctx.markChanged();
  return {
    status: 'ok',
    message: removeAll
      ? `Cleared the current selection (${removed} atoms deselected).`
      : `Deselected ${removed} atoms; ${remaining} atoms remain selected.`,
  };
};

export const countAtomsHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 0, 1, 'count_atoms [selection]');
  const state = ctx.state;
  let selection: AtomSelection;
  let label: string;
  if (args.length === 0) {
    // PyMOL: count_atoms with no selection counts all atoms, not `sele`.
    selection = ctx.resolveSelection('all');
    label = 'all';
  } else {
    label = argText(args[0]);
    if (!label) throw new Error('Usage: count_atoms [selection]');
    selection = ctx.resolveSelection(label);
  }
  const atoms = selectionSize(selection);
  const residues = countSelectionResidues(selection, state.objects.map((o) => ({ id: o.id, name: o.name, atoms: o.atoms, byKey: o.byKey })));
  return {
    status: 'ok',
    message: `${label}: ${atoms} atoms in ${residues} residues.`,
  };
};

function showRepresentation(
  ctx: CommandContext,
  args: string[],
  replaceAll: boolean,
  usage: string,
): CommandRunResult {
  guardArgs(args, 1, 2, usage);
  const kind = resolveRepKind(args[0]);
  const target = resolveTarget(ctx, args[1]);
  requireNonEmptyTarget(ctx, target, replaceAll ? 'as' : 'show');
  const state = ctx.state;
  let added = 0;
  let removed = 0;
  for (const [objId, keys] of target.selection) {
    const obj = findObject(state, objId);
    if (!obj) continue;
    const rec = ensureMask(state, objId);
    for (const key of keys) {
      if (!obj.byKey.has(key)) continue;
      if (replaceAll) {
        for (const other of REP_KINDS) {
          if (other !== kind && rec[other].delete(key)) removed++;
        }
      }
      if (!rec[kind].has(key)) {
        rec[kind].add(key);
        added++;
      }
    }
  }
  if (added === 0 && removed === 0) {
    return {
      status: 'noop',
      message: `No change: ${kind} is already shown on the selected atoms.`,
    };
  }
  ctx.markChanged();
  let total = 0;
  for (const rec of state.masks.values()) total += rec[kind].size;
  if (replaceAll) {
    return {
      status: 'ok',
      message: `Displayed ${added} atoms as ${kind}${removed ? ` (cleared ${removed} other representation assignments)` : ''}.`,
    };
  }
  return {
    status: 'ok',
    message: `Showed ${kind} on ${added} atoms (${total} atoms in ${kind} mask).`,
  };
}

export const showHandler: CommandHandler = (ctx, args) => showRepresentation(ctx, args, false, 'show <representation>[, <selection>]');

export const showAsHandler: CommandHandler = (ctx, args) =>
  showRepresentation(ctx, args, true, 'show_as <representation>[, <selection>]');

export const hideHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 1, 2, 'hide <representation|everything>[, <selection>]');
  const state = ctx.state;
  const first = argText(args[0]).toLowerCase();
  if (first === 'everything' || first === 'all') {
    let removed = 0;
    if (args.length === 2) {
      const label = argText(args[1]);
      if (!label) throw new Error('Usage: hide everything[, <selection>]');
      const target = ctx.resolveSelection(label);
      for (const [objId, keys] of target) {
        const rec = state.masks.get(objId);
        if (!rec) continue;
        for (const kind of REP_KINDS) {
          for (const key of keys) if (rec[kind].delete(key)) removed++;
        }
      }
    } else {
      for (const rec of state.masks.values()) {
        for (const kind of REP_KINDS) {
          removed += rec[kind].size;
          rec[kind].clear();
        }
      }
      state.masks.clear();
    }
    if (removed === 0) return { status: 'noop', message: 'Nothing to hide.' };
    ctx.markChanged();
    return { status: 'ok', message: `Hid all representations (${removed} representation assignments removed).` };
  }
  const kind = resolveRepKind(args[0]);
  const target = resolveTarget(ctx, args[1]);
  let removed = 0;
  for (const [objId, keys] of target.selection) {
    const rec = state.masks.get(objId);
    if (!rec) continue;
    for (const key of keys) if (rec[kind].delete(key)) removed++;
  }
  if (removed === 0) return { status: 'noop', message: `Nothing to hide: ${kind} is not shown on the selected atoms.` };
  ctx.markChanged();
  return { status: 'ok', message: `Hid ${kind} on ${removed} atoms.` };
};

/**
 * Resolves the color argument before any state is touched: a theme name takes
 * the theme path, anything else must resolve to a hex, and an unknown color
 * throws while the state is still untouched.
 */
function resolveColorArg(
  state: DomainState,
  rawColor: string,
): { theme: true; name: ColorTheme } | { theme: false; hex: string } {
  if (!state.customColors.has(rawColor.trim().toLowerCase()) && isColorTheme(rawColor)) {
    return { theme: true, name: rawColor };
  }
  const hex = resolveColorHex(rawColor, state.customColors);
  if (!hex) {
    throw new Error(
      `Unknown color '${rawColor}'. Use a palette name, #rrggbb, or define one with set_color.`,
    );
  }
  return { theme: false, hex };
}

function applyColor(ctx: CommandContext, args: string[], deep: boolean): CommandRunResult {
  const command = deep ? 'color_deep' : 'color';
  const state = ctx.state;
  const rawColor = argText(args[0]);
  if (!rawColor) throw new Error(`Usage: ${command} <color>[, <selection>]`);
  const target = resolveTarget(ctx, args[1]);
  requireNonEmptyTarget(ctx, target, command);
  const flags = deep ? 0 : parseColorTail(args, command);
  // PyMOL's `flags & 0x1` suppresses the atom-coloring pass; the object-color
  // switch still runs, so only the object color changes.
  const objectOnly = (flags & 0x1) !== 0;
  // Resolved first: `color_deep` clears representation overrides below, and an
  // unknown color must not leave the state half-cleared.
  const color = resolveColorArg(state, rawColor);
  // PyMOL `color_deep` unsets every object/atom-level color setting first, so
  // representation overrides (`cartoon_color`, `stick_color`, …) stop hiding
  // the new atom color.
  let cleared = 0;
  if (deep) {
    for (const [objId, keys] of target.selection) {
      const byKind = state.repColors.get(objId);
      if (!byKind) continue;
      for (const map of byKind.values()) {
        for (const key of keys) if (map.delete(key)) cleared++;
      }
      if ([...byKind.values()].every((map) => map.size === 0)) state.repColors.delete(objId);
    }
  }
  if (color.theme) {
    if (objectOnly) {
      return {
        status: 'noop',
        message: `Nothing to do: flags=1 suppresses atom coloring and the ${rawColor} theme has no object-level color.`,
      };
    }
    const result = applyThemeColors(state, target.selection, color.name);
    if (result.changed === 0 && cleared === 0) {
      return {
        status: 'noop',
        message: `No color changes: atoms already use the ${rawColor} theme colors.`,
        warnings: result.warnings,
      };
    }
    ctx.markChanged();
    return {
      status: 'ok',
      message: `Colored ${result.changed} atoms by ${rawColor} theme${cleared ? ` (cleared ${cleared} representation color overrides)` : ''}.`,
      warnings: result.warnings,
    };
  }
  const { hex } = color;
  let changed = 0;
  if (!objectOnly) {
    for (const [objId, keys] of target.selection) {
      const obj = findObject(state, objId);
      if (!obj) continue;
      for (const key of keys) {
        if (!obj.byKey.has(key)) continue;
        const map = ensureColors(state, objId);
        if (map.get(key) !== hex) {
          // Re-insert so the newest assignment is last: overpaint layers are
          // applied in map order and later layers win.
          map.delete(key);
          map.set(key, hex);
          changed++;
        }
      }
    }
  }
  // PyMOL's second switch in ExecutiveColor: a target that survived
  // SelectorGetTmp2Result as a plain name list also sets `CObject::Color`.
  const objectIds = objectColorTargetIds(state, args.length > 1 ? argText(args[1]) : deep ? 'all' : undefined);
  let objectsChanged = 0;
  if (objectIds) {
    for (const id of objectIds) {
      if (state.objectColors.get(id) === hex) continue;
      state.objectColors.set(id, hex);
      objectsChanged++;
    }
  }
  if (changed === 0 && cleared === 0 && objectsChanged === 0) {
    return {
      status: 'noop',
      message: objectOnly
        ? `No color changes: ${objectIds?.length ?? 0} object(s) already use the object-level color ${hex}.`
        : `No color changes: ${selectionSize(target.selection)} atoms are already ${rawColor.toLowerCase()} (${hex}).`,
    };
  }
  ctx.markChanged();
  const parts: string[] = [];
  if (!objectOnly) parts.push(`Colored ${changed} atoms ${rawColor.toLowerCase()} (${hex})`);
  if (objectsChanged > 0) parts.push(`set the object-level color of ${objectsChanged} object${objectsChanged === 1 ? '' : 's'}`);
  let message = `${parts.join('; ')}.`;
  if (cleared) message += ` Cleared ${cleared} representation color overrides.`;
  return { status: 'ok', message };
}

/**
 * PyMOL's tail arguments are positional: `color c [, selection [, quiet [, flags]]]`.
 * MolStudio has no quiet channel, so `quiet` is accepted and ignored; `flags`
 * is honoured (0x1 = suppress atom coloring, object color only). The
 * `flags=<n>` keyword form used by `util.cba`/`util.cbh` is accepted too.
 */
function parseColorTail(args: string[], command: string): number {
  let flags = 0;
  for (let i = 2; i < args.length; i++) {
    const text = argText(args[i]).trim();
    const keyword = /^flags\s*=\s*(.*)$/i.exec(text);
    const value = keyword ? keyword[1].trim() : i === 3 ? text : null;
    if (value === null) {
      if (!/^[+-]?\d+$/.test(text)) {
        throw new Error(`${command}: expected an integer quiet flag, got '${text}'.`);
      }
      continue;
    }
    if (!/^[+-]?\d+$/.test(value)) {
      throw new Error(`${command}: expected an integer flags value, got '${value}'.`);
    }
    flags = Number.parseInt(value, 10);
  }
  return flags;
}

/** PyMOL name patterns (`WordMatch`): `*` and `?` wildcards, case-insensitive. */
function namePatternToRegExp(pattern: string): RegExp {
  let source = '^';
  for (const ch of pattern) {
    if (ch === '*') source += '.*';
    else if (ch === '?') source += '.';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`, 'i');
}

/**
 * PyMOL only sets the object-level color (`CObject::Color`) when the color
 * target survives `SelectorGetTmp2Result` as a plain list of names: `color red,
 * obj1` and `color red, all` set it, while `color red, polymer`, `color red,
 * (obj1)` and `color red` (default `(all)`) compile to a temporary selection
 * and only set atom colors. Returns the object ids that take the object color,
 * or null when the target is a selection expression.
 */
function objectColorTargetIds(state: DomainState, label: string | undefined): string[] | null {
  const text = (label ?? '').trim();
  if (!text) return null;
  if (/[()'"/]/.test(text)) return null;
  const ids: string[] = [];
  for (const word of text.split(/\s+/)) {
    if (!word) continue;
    if (word.toLowerCase() === 'all') {
      for (const obj of state.objects) if (!ids.includes(obj.id)) ids.push(obj.id);
      continue;
    }
    if (RESERVED_SELECTION_NAMES.has(word.toLowerCase())) return null;
    if (word.includes('*') || word.includes('?')) {
      const pattern = namePatternToRegExp(word);
      const matched = state.objects.filter((obj) => pattern.test(obj.name) || pattern.test(obj.id));
      if (matched.length === 0) return null;
      for (const obj of matched) if (!ids.includes(obj.id)) ids.push(obj.id);
      continue;
    }
    const obj = findObjectByName(state, word);
    // A named selection or an unknown word compiles to a temp selection.
    if (!obj) return null;
    if (!ids.includes(obj.id)) ids.push(obj.id);
  }
  return ids.length > 0 ? ids : null;
}

/**
 * PyMOL `set_object_color`: set only the object-level color
 * (`CObject::Color`), leaving every atom color and `<rep>_color` override
 * untouched. `none`, `default` and `-1` clear it (PyMOL maps `-1` to
 * `cColorDefault`), so uncolored atoms fall back to the representation default.
 */
export const setObjectColorHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 2, 2, 'set_object_color <object>, <color|none|-1>');
  const state = ctx.state;
  const name = argText(args[0]);
  if (!name) throw new Error('Usage: set_object_color <object>, <color|none|-1>');
  const obj = findObjectByName(state, name);
  if (!obj) throw new Error(`set_object_color: object '${name}' not found.`);
  const raw = argText(args[1]).trim();
  const lower = raw.toLowerCase();
  if (lower === 'none' || lower === 'default' || lower === '-1') {
    if (!state.objectColors.has(obj.id)) {
      return {
        status: 'noop',
        message: `Object '${obj.name}' has no object-level color to clear.`,
      };
    }
    state.objectColors.delete(obj.id);
    ctx.markChanged();
    return {
      status: 'ok',
      message: `Cleared the object-level color of '${obj.name}'; uncolored atoms follow the representation default.`,
    };
  }
  const hex = resolveColorHex(raw, state.customColors);
  if (!hex) {
    throw new Error(
      `Unknown color '${raw}'. Use a palette name, #rrggbb, or define one with set_color.`,
    );
  }
  if (state.objectColors.get(obj.id) === hex) {
    return {
      status: 'noop',
      message: `Object '${obj.name}' already has the object-level color ${hex}.`,
    };
  }
  state.objectColors.set(obj.id, hex);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Object '${obj.name}' now has the object-level color ${hex} (atoms without an atom color inherit it).`,
  };
};

export const colorHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 1, 4, 'color <color>[, <selection>[, <quiet>[, <flags>]]]');
  return applyColor(ctx, args, false);
};

/** PyMOL `color_deep`: unset atom-level `<rep>_color` overrides, then color. */
export const colorDeepHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 1, 3, 'color_deep <color>[, <selection>[, <quiet>]]');
  return applyColor(ctx, args, true);
};

function parseColorSpec(spec: string, custom: Map<string, string>): string {
  const text = spec.trim();
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) {
      throw new Error(`set_color: expected [r, g, b] with three components in 0..1, got '${text}'.`);
    }
    const parts = text.slice(1, -1).split(',').map((p) => p.trim());
    if (parts.length !== 3 || parts.some((p) => p === '')) {
      throw new Error(`set_color: expected [r, g, b] with three components in 0..1, got '${text}'.`);
    }
    const values: number[] = [];
    for (const part of parts) {
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(part)) {
        throw new Error(`set_color: RGB component '${part}' is not a number.`);
      }
      const v = Number(part);
      if (!Number.isFinite(v) || v < 0 || v > 1) {
        throw new Error(`set_color: RGB components must be in 0..1 (got '${part}').`);
      }
      values.push(v);
    }
    return `#${values.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
  }
  if (text.startsWith('#')) {
    const hex = resolveColorHex(text, custom);
    if (!hex) throw new Error(`set_color: invalid hex color '${text}'. Expected #rrggbb.`);
    return hex;
  }
  const hex = resolveColorHex(argText(text), custom);
  if (!hex) {
    throw new Error(
      `set_color: expected [r, g, b] (0..1), #rrggbb, or an existing color name; got '${text}'.`,
    );
  }
  return hex;
}

export const setColorHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 2, 2, 'set_color <name>, [r, g, b] | #rrggbb | <color>');
  const state = ctx.state;
  const name = argText(args[0]).toLowerCase();
  if (!/^[a-z][a-z0-9_]*$/.test(name)) {
    throw new Error(
      `Invalid color name '${argText(args[0])}'. Use letters, digits and underscores, starting with a letter.`,
    );
  }
  const hex = parseColorSpec(args[1], state.customColors);
  const existing = state.customColors.get(name);
  if (existing === hex) {
    return { status: 'noop', message: `Color '${name}' is already defined as ${hex}.` };
  }
  state.customColors.set(name, hex);
  ctx.markChanged();
  return { status: 'ok', message: `Defined color ${name} = ${hex}.` };
};

export const zoomHandler: CommandHandler = async (ctx, args) => {
  guardArgs(args, 0, 2, 'zoom [selection[, buffer]]');
  const target =
    args.length === 0
      ? { selection: ctx.resolveSelection('all'), label: 'all', explicit: false }
      : { selection: ctx.resolveSelection(argText(args[0])), label: argText(args[0]), explicit: true };
  if (args.length > 0 && !target.label) throw new Error('Usage: zoom [selection[, buffer]]');
  requireNonEmptyTarget(ctx, target, 'zoom');
  let buffer = 0;
  if (args.length === 2) {
    buffer = parseFiniteNumber(args[1], 'zoom buffer');
    if (buffer < 0) throw new Error(`zoom: buffer must be ≥ 0 Å (got ${buffer}).`);
  }
  await ctx.focusAtoms(target.selection, { buffer, centerOnly: false });
  return {
    status: 'ok',
    message: `Zoomed to ${target.label}${args.length === 2 ? ` (buffer ${buffer} Å)` : ''}.`,
  };
};

export const centerHandler: CommandHandler = async (ctx, args) => {
  guardArgs(args, 0, 1, 'center [selection]');
  const target =
    args.length === 0
      ? { selection: ctx.resolveSelection('all'), label: 'all', explicit: false }
      : { selection: ctx.resolveSelection(argText(args[0])), label: argText(args[0]), explicit: true };
  if (args.length > 0 && !target.label) throw new Error('Usage: center [selection]');
  requireNonEmptyTarget(ctx, target, 'center');
  await ctx.focusAtoms(target.selection, { buffer: 0, centerOnly: true });
  return { status: 'ok', message: `Centered on ${target.label}.` };
};

export const resetHandler: CommandHandler = async (ctx, args) => {
  guardArgs(args, 0, 0, 'reset');
  await ctx.resetCamera();
  return { status: 'ok', message: 'Camera reset.' };
};

function parseBackground(raw: string, custom: Map<string, string>): string {
  const text = raw.trim().toLowerCase();
  if (!text) throw new Error('bg_color: missing background color.');
  // Light theme only: legacy 'dark' scripts map silently to white.
  if (text === 'white' || text === 'dark') return 'white';
  const hex = resolveColorHex(raw.trim(), custom);
  if (!hex) {
    throw new Error(`Unknown background color '${raw}'. Use white, a palette name or #rrggbb.`);
  }
  return hex;
}

export const bgColorHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 1, 1, 'bg_color <white|color>');
  const state = ctx.state;
  const value = parseBackground(argText(args[0]), state.customColors);
  if (state.lighting.background === value) {
    return { status: 'noop', message: `Background is already ${value}.` };
  }
  state.lighting.background = value;
  state.graphics = syncGraphicsWithViewSettings(state.graphics, value, state.cameraMode);
  ctx.markChanged();
  return { status: 'ok', message: `Background set to ${value}.` };
};

const SUPPORTED_LIGHTING_CHOICES =
  'default, simple, full, soft, gentle, flat (ChimeraX lighting keywords); classic, outline, soft-shadows, publication (legacy MolStudio; use Flat (legacy) or applyLegacyGraphicsPreset for legacy flat)';

function resolveStyleLightingPreset(value: string): GraphicsPresetDefinition {
  const raw = value.trim();
  const lower = raw.toLowerCase();
  if ((CHIMERAX_LIGHTING_KEYWORDS as readonly string[]).includes(lower)) {
    return findGraphicsPreset(lower)!;
  }
  if (lower.startsWith('chimerax-')) {
    const def = findGraphicsPreset(lower);
    if (def && def.source === 'chimerax') return def;
  }
  const legacyById = findLegacyGraphicsPreset(lower);
  if (legacyById) return legacyById;
  const legacyByName = LEGACY_GRAPHICS_PRESETS.find((p) => p.name.toLowerCase() === lower);
  if (legacyByName) return legacyByName;
  const byName = findGraphicsPreset(raw);
  if (byName && byName.source === 'chimerax') return byName;
  throw new Error(`Unknown lighting preset '${value}'. Supported presets: ${SUPPORTED_LIGHTING_CHOICES}.`);
}

function applyLightingPresetToDomain(
  state: DomainState,
  def: GraphicsPresetDefinition,
  markChanged: () => void,
): CommandRunResult {
  const graphics = syncGraphicsWithViewSettings(state.graphics, state.lighting.background, state.cameraMode);
  const isLegacy = Boolean(def.legacy && isLegacyLightingPresetId(def.id));
  if (isLegacy) {
    if (state.lighting.preset === def.id && graphics.preset?.id === def.id && !isPresetModified(graphics, def)) {
      return { status: 'noop', message: `Lighting preset is already '${def.id}' (legacy).` };
    }
    state.graphics = applyGraphicsPreset(graphics, def);
    state.lighting.preset = def.id as DomainState['lighting']['preset'];
    markChanged();
    return { status: 'ok', message: `Lighting preset set to '${def.name}' (legacy '${def.id}').` };
  }
  if (graphics.preset?.id === def.id && !isPresetModified(graphics, def)) {
    return { status: 'noop', message: `Lighting preset is already '${def.id}'.` };
  }
  state.graphics = applyGraphicsPreset(graphics, def);
  markChanged();
  return { status: 'ok', message: `Lighting preset set to '${def.name}' (${def.id}).` };
}

export const styleHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 2, 2, 'style <lighting|background>, <value>');
  const state = ctx.state;
  const prop = argText(args[0]).toLowerCase();
  const value = argText(args[1]);
  if (prop === 'lighting') {
    const def = resolveStyleLightingPreset(value);
    return applyLightingPresetToDomain(state, def, () => ctx.markChanged());
  }
  if (prop === 'background') {
    const bg = parseBackground(value, state.customColors);
    if (state.lighting.background === bg) {
      return { status: 'noop', message: `Background is already ${bg}.` };
    }
    state.lighting.background = bg;
    state.graphics = syncGraphicsWithViewSettings(state.graphics, bg, state.cameraMode);
    ctx.markChanged();
    return { status: 'ok', message: `Background set to ${bg}.` };
  }
  throw new Error(`Unsupported style property '${prop}'. Supported properties: lighting, background.`);
};

/**
 * ChimeraX-compatible `lighting [preset]` command (extension):
 * - `lighting` (no argument): report current lighting summary.
 * - `lighting <default|simple|full|soft|gentle|flat>`: apply that exact ChimeraX
 *   preset (keyword `'flat'` maps to `chimerax-flat`, never legacy flat).
 */
export const lightingHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 0, 1, 'lighting [default|simple|full|soft|gentle|flat]');
  const state = ctx.state;
  if (args.length === 0) {
    const g = state.graphics;
    const activeId = g.preset?.id ?? 'custom';
    const modified = g.preset ? isPresetModified(g, g.preset.id) : false;
    return {
      status: 'ok',
      message:
        `Lighting: preset=${activeId}${modified ? ' (modified)' : ''}, model=${g.lighting.model}, ` +
        `ambient=${g.lighting.ambientIntensity}, key=${g.lighting.keyLight.intensity}, ` +
        `fill=${g.lighting.fillLight?.intensity ?? 'n/a'}, silhouette=${g.effects.outline.enabled ? 'on' : 'off'}`,
    };
  }
  const keyword = argText(args[0]).trim().toLowerCase();
  if (!(CHIMERAX_LIGHTING_KEYWORDS as readonly string[]).includes(keyword)) {
    throw new Error(
      `lighting: unknown ChimeraX lighting preset '${argText(args[0])}'. Supported keywords: ${CHIMERAX_LIGHTING_KEYWORDS.join(', ')}.`,
    );
  }
  const def = findGraphicsPreset(keyword)!;
  return applyLightingPresetToDomain(state, def, () => ctx.markChanged());
};

function setObjectEnabled(ctx: CommandContext, args: string[], enabled: boolean): CommandRunResult {
  const command = enabled ? 'enable' : 'disable';
  guardArgs(args, 1, 1, `${command} <object|selection>`);
  const state = ctx.state;
  const cleaned = argText(args[0]);
  if (!cleaned) throw new Error(`Usage: ${command} <object|selection>`);
  let targetIds: string[];
  const direct = findObjectByName(state, cleaned);
  if (direct) {
    targetIds = [direct.id];
  } else {
    const sel = ctx.resolveSelection(cleaned);
    targetIds = [...sel.keys()].filter((id) => !!findObject(state, id));
    if (targetIds.length === 0) throw new Error(`${command}: no objects matched '${cleaned}'.`);
  }
  const changedIds: string[] = [];
  for (const id of targetIds) {
    const current = state.objectVisible.get(id) ?? true;
    if (current !== enabled) {
      state.objectVisible.set(id, enabled);
      changedIds.push(id);
    }
  }
  if (changedIds.length === 0) {
    return {
      status: 'noop',
      message: enabled
        ? `All matched objects are already enabled (${targetIds.join(', ')}).`
        : `All matched objects are already disabled (${targetIds.join(', ')}).`,
    };
  }
  ctx.markChanged();
  return {
    status: 'ok',
    message: `${enabled ? 'Enabled' : 'Disabled'} ${changedIds.length} object${changedIds.length === 1 ? '' : 's'}: ${changedIds.join(', ')}.`,
  };
}

export const enableHandler: CommandHandler = (ctx, args) => setObjectEnabled(ctx, args, true);
export const disableHandler: CommandHandler = (ctx, args) => setObjectEnabled(ctx, args, false);

/**
 * PyMOL `delete all` ("delete all objects and selections"): every object and
 * named selection goes away. Measurements, overlays and analysis results are
 * annotations of object atoms, so they leave with the objects. Settings
 * (lighting, clipping, camera mode, stick radius), custom colors and stored
 * scenes are kept, and one undo step restores the whole session.
 */
function deleteEverything(ctx: CommandContext): CommandRunResult {
  const state = ctx.state;
  const objects = state.objects.length;
  const selections = state.selections.length;
  const measurements = state.measurements.length;
  const results = state.results.length;
  if (
    objects === 0 &&
    !hasSurfaceLayers(state.surfaceColoring) &&
    selections === 0 &&
    measurements === 0 &&
    results === 0 &&
    state.overlays.length === 0 &&
    selectionSize(state.currentSelection) === 0
  ) {
    return { status: 'noop', message: 'Nothing to delete: the session is already empty.' };
  }
  state.objects = [];
  state.surfaceColoring = emptySurfaceColoring();
  state.selections = [];
  state.currentSelection = emptySelection();
  state.masks.clear();
  state.colors.clear();
  state.repColors.clear();
  state.objectColors.clear();
  state.objectVisible.clear();
  state.labels.clear();
  state.measurements = [];
  state.overlays = [];
  state.results = [];
  ctx.markChanged();
  return {
    status: 'ok',
    message:
      `Deleted ${objects} object${objects === 1 ? '' : 's'}, ` +
      `${selections} named selection${selections === 1 ? '' : 's'}, ` +
      `${measurements} measurement${measurements === 1 ? '' : 's'} and ` +
      `${results} result${results === 1 ? '' : 's'}.`,
  };
}

export const deleteHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 1, 1, 'delete <object|named selection|measurement|all>');
  const state = ctx.state;
  const cleaned = argText(args[0]);
  if (!cleaned) throw new Error('Usage: delete <object|named selection|measurement|all>');
  const obj = findObjectByName(state, cleaned);
  if (obj) {
    const atomCount = obj.atoms.length;
    const name = obj.name;
    removeObject(state, obj.id);
    // Prune overlays of surviving results and drop overlays that became empty.
    state.overlays = state.overlays
      .map((ov) => {
        const members: AtomSelection = new Map();
        for (const [oid, keys] of ov.members) {
          const live = findObject(state, oid)?.byKey;
          if (!live) continue;
          const keep = new Set<string>();
          for (const k of keys) if (live.has(k)) keep.add(k);
          if (keep.size) members.set(oid, keep);
        }
        return { ...ov, members };
      })
      .filter((ov) => selectionSize(ov.members) > 0);
    ctx.markChanged();
    return { status: 'ok', message: `Deleted object '${name}' (${atomCount} atoms).` };
  }
  // An object literally named "all" wins over the PyMOL keyword.
  if (cleaned.toLowerCase() === 'all') return deleteEverything(ctx);

  // Named selections resolve case-insensitively (same as `select`); prefer an
  // exact-case match when both exist.
  let selIndex = state.selections.findIndex((s) => s.name === cleaned);
  if (selIndex < 0) {
    const lower = cleaned.toLowerCase();
    selIndex = state.selections.findIndex((s) => s.name.toLowerCase() === lower);
  }
  if (selIndex >= 0) {
    const sel = state.selections[selIndex];
    state.selections.splice(selIndex, 1);
    ctx.markChanged();
    return { status: 'ok', message: `Deleted selection '${sel.name}'.` };
  }
  // Measurements are deletable by name (e.g. `delete "distance 1"` or the
  // auto name), mirroring PyMOL's `delete dist01` for distance objects.
  const lowerName = cleaned.toLowerCase();
  const measIndex = state.measurements.findIndex((m) => m.name.toLowerCase() === lowerName);
  if (measIndex >= 0) {
    const meas = state.measurements[measIndex];
    state.measurements.splice(measIndex, 1);
    state.overlays = state.overlays.filter((o) => o.id !== meas.overlayId);
    state.results = state.results.filter((r) => r.id !== meas.resultId);
    ctx.markChanged();
    return { status: 'ok', message: `Deleted measurement '${meas.name}'.` };
  }
  throw new Error(`Nothing named '${cleaned}' found to delete.`);
};

export const setNameHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 2, 2, 'set_name <old>, <new>');
  const state = ctx.state;
  const oldName = argText(args[0]);
  const newName = argText(args[1]);
  if (!oldName || !newName) throw new Error('Usage: set_name <old>, <new>');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.\-]*$/.test(newName)) {
    throw new Error(
      `Invalid name '${newName}'. Use letters, digits, '_', '-' and '.' (no spaces).`,
    );
  }
  if (newName === oldName) return { status: 'noop', message: `Name is already '${oldName}'.` };
  const obj = findObjectByName(state, oldName);
  if (obj) {
    const clash = state.objects.find(
      (o) => o.id !== obj.id && o.name.toLowerCase() === newName.toLowerCase(),
    );
    if (clash) throw new Error(`An object named '${newName}' already exists.`);
    const before = obj.name;
    obj.name = newName;
    ctx.markChanged();
    return { status: 'ok', message: `Renamed object '${before}' to '${newName}'.` };
  }
  const sel = state.selections.find((s) => s.name === oldName);
  if (sel) {
    validateSelectionName(newName);
    const clash = state.selections.find((s) => s.id !== sel.id && s.name === newName);
    if (clash) throw new Error(`A selection named '${newName}' already exists.`);
    const before = sel.name;
    sel.name = newName;
    ctx.markChanged();
    return { status: 'ok', message: `Renamed selection '${before}' to '${newName}'.` };
  }
  throw new Error(`Nothing named '${oldName}' found to rename.`);
};

/** PyMOL's trailing `zoom` flag on `copy target, source [, zoom]`. */
function parseCopyZoom(raw: string): boolean {
  const value = argText(raw).toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(value)) return true;
  if (['0', 'off', 'false', 'no'].includes(value)) return false;
  throw new Error(`copy: the zoom flag must be 0 or 1 (got '${argText(raw)}').`);
}

/**
 * PyMOL `copy target, source [, zoom]`: a new object that is an identical copy
 * of an existing one. The copy owns its own id and name and its own masks,
 * colors, `<rep>_color` overrides, object color and labels, so later commands
 * on either object never touch the other. Measurements, analysis results and
 * named selections belong to the source object's atoms and are not copied.
 * The new object is visible, like every other freshly created object.
 */
export const copyHandler: CommandHandler = async (ctx, args) => {
  guardArgs(args, 2, 3, 'copy <target>, <source>[, zoom]');
  const state = ctx.state;
  const target = argText(args[0]);
  const sourceName = argText(args[1]);
  if (!target || !sourceName) throw new Error('Usage: copy <target>, <source>[, zoom]');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.\-]*$/.test(target)) {
    throw new Error(
      `copy: invalid name '${target}'. Use letters, digits, '_', '-' and '.' (no spaces).`,
    );
  }
  const source = findObjectByName(state, sourceName);
  if (!source) throw new Error(`copy: object '${sourceName}' not found.`);
  const clash = state.objects.find(
    (o) => o.name.toLowerCase() === target.toLowerCase() || o.id.toLowerCase() === target.toLowerCase(),
  );
  if (clash) throw new Error(`copy: an object named '${clash.name}' already exists.`);
  const zoom = args.length === 3 ? parseCopyZoom(args[2]) : false;
  const id = makeObjectId(target, new Set(state.objects.map((o) => o.id)));
  // Atom arrays are immutable (copy-on-write), so the copy can share them; the
  // per-object display state below is duplicated so the two stay independent.
  const copy: DomainObject = {
    ...source,
    id,
    name: target,
    revision: 1,
    byKey: new Map(source.byKey),
    superpose: source.superpose
      ? {
          ...source.superpose,
          transform: {
            rotation: [...source.superpose.transform.rotation] as Mat3,
            translation: [...source.superpose.transform.translation] as Vec3,
          },
        }
      : undefined,
  };
  state.objects.push(copy);
  state.objectVisible.set(id, true);
  const masks = state.masks.get(source.id);
  if (masks) {
    state.masks.set(
      id,
      Object.fromEntries(
        REP_KINDS.map((kind) => [kind, new Set(masks[kind] ?? [])]),
      ) as Record<RepKind, Set<string>>,
    );
  }
  const colors = state.colors.get(source.id);
  if (colors) state.colors.set(id, new Map(colors));
  const repColors = state.repColors.get(source.id);
  if (repColors) {
    state.repColors.set(
      id,
      new Map([...repColors].map(([kind, map]) => [kind, new Map(map)])),
    );
  }
  const objectColor = state.objectColors.get(source.id);
  if (objectColor) state.objectColors.set(id, objectColor);
  const labels = state.labels.get(source.id);
  if (labels) state.labels.set(id, new Map(labels));
  ctx.markChanged();
  if (zoom) {
    const members: AtomSelection = new Map([[id, new Set(copy.atoms.map((atom) => atom.key))]]);
    await ctx.focusAtoms(members, { buffer: 0, centerOnly: false });
  }
  return {
    status: 'ok',
    message: `Copied object '${source.name}' to '${target}' (${copy.atoms.length} atoms).`,
  };
};

const LABEL_FIELDS = new Set(['resn', 'resi', 'chain', 'name', 'elem', 'object', 'b', 'q', 'oneletter']);
// Fields that vary per atom. Formats built only from residue-level fields
// (resn/resi/chain/oneletter/object or literals) label one atom per residue —
// the CA when present — matching PyMOL's residue-label convention.
const ATOM_LEVEL_LABEL_FIELDS = new Set(['name', 'elem', 'b', 'q']);
type LabelFormatter =
  | { clear: true }
  | { clear: false; residueLevel: boolean; format: (atom: AtomRecord, objectName: string) => string };

function splitTopLevelPlus(expr: string): string[] {
  const terms: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < expr.length) current += expr[++i];
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '+') {
      terms.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error('label: unterminated quoted literal in format expression.');
  terms.push(current.trim());
  return terms;
}

function tryParseLabelExpression(expr: string): LabelFormatter | null {
  const terms = splitTopLevelPlus(expr);
  if (terms.length === 0) return null;
  const parsed: ({ kind: 'field'; name: string } | { kind: 'literal'; text: string })[] = [];
  for (const term of terms) {
    if (!term) return null;
    if (term.length >= 2 && (term[0] === '"' || term[0] === "'") && term[term.length - 1] === term[0]) {
      parsed.push({ kind: 'literal', text: term.slice(1, -1).replace(/\\(.)/g, '$1') });
      continue;
    }
    if (LABEL_FIELDS.has(term)) {
      parsed.push({ kind: 'field', name: term });
      continue;
    }
    return null;
  }
  return {
    clear: false,
    residueLevel: !parsed.some((p) => p.kind === 'field' && ATOM_LEVEL_LABEL_FIELDS.has(p.name)),
    format: (atom, objectName) =>
      parsed
        .map((p) => {
          if (p.kind === 'literal') return p.text;
          return labelFieldValue(p.name, atom, objectName);
        })
        .join(''),
  };
}

function parseLabelFormat(rawArg: string): LabelFormatter {
  const raw = rawArg.trim();
  if (raw === '' || raw === '""' || raw === "''") return { clear: true };
  // PyMOL-style template: "text %s ..." % (resn, resi)
  const templateMatch = /^(["'])([\s\S]*)\1\s*%\s*\(([\s\S]*)\)$/.exec(raw);
  if (templateMatch) {
    const template = templateMatch[2];
    const fields = templateMatch[3].split(',').map((f) => f.trim()).filter((f) => f !== '');
    if (fields.length === 0) throw new Error('label: template field list is empty.');
    for (const f of fields) {
      if (!LABEL_FIELDS.has(f)) {
        throw new Error(`label: unsupported field '${f}' (supported: resn, resi, chain, name, elem, object, b, q, oneletter).`);
      }
    }
    const pieces: string[] = [];
    let fieldIndex = 0;
    for (let i = 0; i < template.length; i++) {
      const ch = template[i];
      if (ch !== '%') {
        pieces.push(ch);
        continue;
      }
      if (i + 1 >= template.length) throw new Error('label: trailing % in template.');
      if (template[i + 1] === '%') {
        pieces.push('%');
        i++;
        continue;
      }
      // Accept full printf specifiers (e.g. %1.2f, %-8s) like PyMOL; the field
      // value is substituted verbatim (b/q are already formatted to 2 dp).
      const specMatch = /^%[-+ #0]*\d*(?:\.\d+)?[sdifg]/.exec(template.slice(i));
      if (!specMatch) {
        throw new Error(
          `label: unsupported format specifier '${template.slice(i, i + 4)}' in template.`,
        );
      }
      if (fieldIndex >= fields.length) {
        throw new Error(
          `label: template has more placeholders than fields (expected ${fields.length}).`,
        );
      }
      const conv = specMatch[0][specMatch[0].length - 1];
      const marker = `\u0000${fieldIndex++}\u0000`;
      pieces.push(`%${conv}`, marker);
      i += specMatch[0].length - 1;
    }
    if (fieldIndex !== fields.length) {
      throw new Error(
        `label: template has ${fieldIndex} placeholder${fieldIndex === 1 ? '' : 's'} but ${fields.length} field${fields.length === 1 ? '' : 's'}.`,
      );
    }
    const joined = pieces.join('');
    return {
      clear: false,
      residueLevel: !fields.some((f) => ATOM_LEVEL_LABEL_FIELDS.has(f)),
      format: (atom, objectName) => {
        let out = joined;
        fields.forEach((f, idx) => {
          const value = labelFieldValue(f, atom, objectName);
          // Function replacer: field values must not be interpreted as `$&` etc.
          out = out.replace(new RegExp(`%[sdifg]\\u0000${idx}\\u0000`, 'g'), () => value);
          out = out.replace(new RegExp(`\\u0000${idx}\\u0000`, 'g'), '');
        });
        return out;
      },
    };
  }
  const quoted =
    raw.length >= 2 && (raw[0] === '"' || raw[0] === "'") && raw[raw.length - 1] === raw[0];
  if (quoted) {
    const inner = raw.slice(1, -1).replace(/\\(.)/g, '$1');
    if (inner.trim() === '') return { clear: true };
    const expr = tryParseLabelExpression(inner);
    if (expr) return expr;
    // A quoted string that is not a valid field expression is a literal label.
    return { clear: false, residueLevel: true, format: () => inner };
  }
  const expr = tryParseLabelExpression(raw);
  if (expr) return expr;
  throw new Error(
    `label: cannot parse format '${raw}'. Use a field expression like resn+resi, 'resn + " " + resi' (fields: resn, resi, chain, name, elem, object, b, q, oneletter), "..." % (resn, resi), or "" to clear.`,
  );
}

function labelFieldValue(field: string, atom: AtomRecord, objectName: string): string {
  switch (field) {
    case 'resn':
      return atom.resn;
    case 'resi':
      return atom.resi;
    case 'chain':
      return atom.chain;
    case 'name':
      return atom.name;
    case 'elem':
      return atom.elem;
    case 'object':
      return objectName;
    case 'b':
      return atom.bfactor.toFixed(2);
    case 'q':
      return atom.occupancy.toFixed(2);
    case 'oneletter':
      return residueOneLetter(atom.resn);
    default:
      return '';
  }
}

export const labelHandler: CommandHandler = (ctx, args) => {
  guardArgs(args, 2, 2, 'label <selection>, <format>');
  const state = ctx.state;
  const targetArg = argText(args[0]);
  if (!targetArg) throw new Error('Usage: label <selection>, <format>');
  const target = ctx.resolveSelection(targetArg);
  requireNonEmptyTarget(ctx, { selection: target, label: targetArg, explicit: true }, 'label');
  const formatter = parseLabelFormat(args[1]);
  let changed = 0;
  // PyMOL's `label` also shows the label representation on those atoms, and
  // `label …, ""` hides it again; the text itself lives in state.labels.
  let shown = 0;
  let hidden = 0;
  for (const [objId, keys] of target) {
    const obj = findObject(state, objId);
    if (!obj) continue;
    const existing = state.labels.get(objId);
    let labelKeys = keys;
    if (!formatter.clear && formatter.residueLevel) {
      // Residue-level labels: one label per residue, anchored on the CA atom
      // (first selected atom of the residue when no CA is in the selection).
      const byResidue = new Map<string, AtomRecord>();
      for (const key of keys) {
        const atom = obj.byKey.get(key);
        if (!atom) continue;
        const prev = byResidue.get(atom.residueKey);
        if (!prev || (prev.name !== 'CA' && atom.name === 'CA')) {
          byResidue.set(atom.residueKey, atom);
        }
      }
      labelKeys = new Set([...byResidue.values()].map((a) => a.key));
    }
    for (const key of labelKeys) {
      const atom = obj.byKey.get(key);
      if (!atom) continue;
      if (formatter.clear) {
        if (existing?.delete(key)) changed++;
        if (state.masks.get(objId)?.labels.delete(key)) hidden++;
      } else {
        const text = formatter.format(atom, obj.name);
        if (text === '') {
          if (existing?.delete(key)) changed++;
          if (state.masks.get(objId)?.labels.delete(key)) hidden++;
        } else {
          if (existing?.get(key) !== text) {
            ensureLabels(state, objId).set(key, text);
            changed++;
          }
          const rec = state.masks.get(objId) ?? ensureMask(state, objId);
          if (!rec.labels.has(key)) {
            rec.labels.add(key);
            shown++;
          }
        }
      }
    }
    if (existing && existing.size === 0) state.labels.delete(objId);
  }
  if (changed === 0 && shown === 0 && hidden === 0) {
    return { status: 'noop', message: formatter.clear ? 'No labels to clear.' : 'No label changes.' };
  }
  ctx.markChanged();
  if (changed === 0) {
    return {
      status: 'ok',
      message: formatter.clear ? `Hid labels on ${hidden} atoms.` : `Showed labels on ${shown} atoms.`,
    };
  }
  return {
    status: 'ok',
    message: formatter.clear ? `Cleared labels from ${changed} atoms.` : `Labeled ${changed} atoms.`,
  };
};

/** Helper used by session GUI APIs to compute atom labels for display (not exported to commands). */
export function formatLabelForAtom(atom: AtomRecord, objectName: string, template: string): string {
  const parsed = parseLabelFormat(template);
  return parsed.clear ? '' : parsed.format(atom, objectName);
}

const NTERMINUS_POLICIES: readonly NTerminusPolicy[] = ['auto', 'force-terminal', 'non-terminal'];

/**
 * Extract `n_terminus=<auto|force-terminal|non-terminal>` option tokens from the
 * top-level comma-split args before `protonation=` rule parsing. Removing them
 * first lets `n_terminus=` appear in any order with `protonation=` (and without a
 * leading selection) without swallowing the rest of a `protonation=` rule string.
 */
function extractNTerminusOption(args: string[]): { nTerminus: NTerminusPolicy; restArgs: string[] } {
  let nTerminus: NTerminusPolicy = 'auto';
  let seen = false;
  const restArgs: string[] = [];
  for (const raw of args) {
    const tok = argText(raw).trim();
    if (!/^n_terminus\s*=/i.test(tok)) {
      restArgs.push(raw);
      continue;
    }
    if (seen) {
      throw new Error(`h_add: duplicate n_terminus parameter. Use ${H_ADD_USAGE}.`);
    }
    seen = true;
    const eq = tok.indexOf('=');
    const value = tok.slice(eq + 1).trim();
    if (!NTERMINUS_POLICIES.includes(value as NTerminusPolicy)) {
      throw new Error(
        `h_add: invalid n_terminus value '${value}' (expected auto, force-terminal, or non-terminal). Use ${H_ADD_USAGE}.`,
      );
    }
    nTerminus = value as NTerminusPolicy;
  }
  return { nTerminus, restArgs };
}

/**
 * Parse `h_add [selection][, protonation=<selector>:<state>[;<selector>:<state>...]]`
 * (plus optional `coordination=off|auto`). Returns overrides and selection text.
 */
function parseHAddArgs(
  args: string[],
  ctx: CommandContext,
): {
  expr: string;
  overrides: ResidueStateOverride[];
  coordinationPolicy: 'auto' | 'off';
  resolveSelector: (selector: string) => ReadonlySet<string>;
} {
  guardArgs(args, 0, 8, H_ADD_USAGE);
  let raw = args.map((a) => argText(a)).join(', ').trim();
  let coordinationPolicy: 'auto' | 'off' = 'auto';
  raw = raw.replace(/(?:^|,)\s*coordination\s*=\s*(auto|off)\s*(?=,|$)/gi, (_m, mode: string, offset: number) => {
    coordinationPolicy = mode.toLowerCase() === 'off' ? 'off' : 'auto';
    return offset === 0 ? '' : ',';
  }).replace(/^,\s*/, '').trim();

  const overrides: ResidueStateOverride[] = [];
  let expr = raw || 'all';
  const pIdx = raw.search(/\bprotonation\s*=/i);
  if (pIdx >= 0) {
    const m = /protonation\s*=/i.exec(raw.slice(pIdx))!;
    expr = raw.slice(0, pIdx).replace(/,\s*$/, '').trim() || 'all';
    let rulesRaw = raw.slice(pIdx + m.index + m[0].length).trim();
    if (
      (rulesRaw.startsWith('"') && rulesRaw.endsWith('"')) ||
      (rulesRaw.startsWith("'") && rulesRaw.endsWith("'"))
    ) {
      rulesRaw = rulesRaw.slice(1, -1).trim();
    }
    for (const chunk of rulesRaw.split(';')) {
      const rule = chunk.trim();
      if (!rule) continue;
      const colon = rule.lastIndexOf(':');
      let selector: string | undefined;
      let stateToken: string;
      if (colon < 0) {
        // `protonation=HIE` shorthand applies state to titratable residues in selection.
        stateToken = rule;
      } else {
        selector = rule.slice(0, colon).trim();
        stateToken = rule.slice(colon + 1).trim();
        if (!selector || !stateToken) throw new Error(`Usage: ${H_ADD_USAGE} (invalid override rule '${rule}').`);
      }
      // Validate state name early so unknown states like XYZ_BAD fail loudly.
      parseProtonationStateToken(stateToken);
      overrides.push(selector ? { selector, state: stateToken } : { state: stateToken });
    }
  }
  // Validate override tokens/state combinations early where selector matches.
  const resolveSelector = (selector: string): ReadonlySet<string> => {
    try {
      const resolved = ctx.resolveSelection(selector);
      const keys = new Set<string>();
      for (const set of resolved.values()) for (const k of set) keys.add(k);
      return keys;
    } catch (err) {
      const simple = selector.trim();
      if (/^\d+[A-Za-z]?$/.test(simple)) {
        const keys = new Set<string>();
        for (const obj of ctx.state.objects) {
          for (const atom of obj.atoms) if (atom.resi === simple) keys.add(atom.key);
        }
        return keys;
      }
      throw err;
    }
  };
  return { expr: expr || 'all', overrides, coordinationPolicy, resolveSelector };
}

export const hAddHandler: CommandHandler = async (ctx, args) => {
  const { nTerminus, restArgs } = extractNTerminusOption(args);
  const { expr, overrides, coordinationPolicy, resolveSelector } = parseHAddArgs(restArgs, ctx);
  const members = ctx.resolveSelection(expr || 'all');
  const state = ctx.state;
  const targets = state.objects.filter((obj) => (members.get(obj.id)?.size ?? 0) > 0);
  if (targets.length === 0) {
    return { status: 'noop', message: 'h_add: selection matched no atoms.' };
  }
  // Catch selector typos on overrides even when matched object scope is small.
  for (const ov of overrides) {
    if (ov.selector && !ov.selector.includes('|')) resolveSelector(ov.selector);
  }

  let total = 0;
  let removedTotal = 0;
  let chargeEdits = 0;
  let replacedObjects = 0;
  const touched: string[] = [];
  const warnings = new Set<string>();
  const protonationReport: ProtonationDecision[] = [];
  const nTerminusReport: NTerminusDecision[] = [];

  for (const obj of targets) {
    if (obj.format === 'unknown') {
      warnings.add(`Skipped '${obj.name}': hydrogen addition supports PDB and mmCIF structures only.`);
      continue;
    }
    const filter = members.get(obj.id)!;
    // Protonate in the source's original frame so the appended rows stay
    // consistent with sourceText; re-apply the superpose transform afterwards.
    const inv = obj.superpose ? invertTransform(obj.superpose.transform) : null;
    const frameAtoms = inv
      ? obj.atoms.map((atom) => {
          const p = transformPoint(inv, atomPosition(atom));
          return { ...atom, x: p[0], y: p[1], z: p[2] };
        })
      : obj.atoms;
    const valenceHints = (await ctx.computeValenceHints?.(obj.id)) ?? undefined;

    // Layer 2 pre-pass (pure, no collectors): decide which titratable residues
    // need a full rebuild (explicit user overrides). ComputeHydrogens below is
    // the single pass that populates protonationReport and warnings.
    const preDecisions = overrides.length > 0
      ? assignProtonationStates(frameAtoms, obj.bonds, {
          overrides,
          coordinationPolicy,
          filter,
          resolveSelector,
        })
      : [];
    const rebuildDecisions = preDecisions.filter((d) => d.source === 'user-override');

    if (rebuildDecisions.length === 0) {
      // Default / pure coordination / external-suggestion path: append-only, no
      // stripping, no source formal charge edits (keeps repeat h_add a noop).
      const reportSlice: ProtonationDecision[] = [];
      const nTermSlice: NTerminusDecision[] = [];
      const warnCollector: string[] = [];
      const placements = computeHydrogens(frameAtoms, obj.bonds, filter, valenceHints, {
        warnings: warnCollector,
        nTerminus,
        nTerminusReport: nTermSlice,
        protonation: {
          coordinationPolicy,
          resolveSelector,
          filter,
          protonationReport: reportSlice,
        },
      });
      // Merge warnings/report before `placements.length === 0` continue so
      // repeated h_add noop runs still surface boundary assumptions.
      for (const w of warnCollector) warnings.add(w);
      protonationReport.push(...reportSlice);
      nTerminusReport.push(...nTermSlice);

      if (placements.length === 0) continue;
      const appended = addHydrogensToSource(obj.format, obj.sourceText, placements);
      if (appended.text === obj.sourceText) continue;
      const parsed = await ctx.parseStructure({
        objectId: obj.id,
        name: obj.name,
        format: obj.format,
        sourceText: appended.text,
        sourceUrl: obj.sourceUrl,
        sourceHash: hashText(appended.text),
        revision: obj.revision + 1,
      });
      const nextObject = parsed.object;
      nextObject.bonds = mergePreservedBonds(nextObject.bonds, obj.bonds, nextObject.byKey);
      if (obj.superpose) {
        nextObject.atoms = applyTransformToAtoms(nextObject.atoms, obj.superpose.transform);
        nextObject.byKey = new Map(nextObject.atoms.map((atom) => [atom.key, atom]));
        nextObject.superpose = obj.superpose;
      }
      const idx = state.objects.findIndex((o) => o.id === obj.id);
      if (idx < 0) throw new Error(`Object '${obj.name}' disappeared while adding hydrogens.`);
      state.objects[idx] = nextObject;
      total += appended.added;
      replacedObjects++;
      touched.push(`'${obj.name}' (+${appended.added})`);
      for (const warning of parsed.warnings) warnings.add(warning);
      continue;
    }

    // Override / external-provider rebuild path: strip old H on affected
    // residues, rewrite formal charges (including clearing stale charges with
    // '0'), then let Layer 3 place the target H counts and append new H rows.
    const rebuildKeys = new Set(rebuildDecisions.map((d) => d.residueKey));
    const stripRes = stripHydrogensFromSource(obj.format, obj.sourceText, {
      residues: rebuildDecisions.map((d) => ({
        chain: d.chain,
        resSeq: d.resSeq,
        insCode: d.insCode,
      })),
    });
    const chargeUpdates: SourceFormalChargeUpdate[] = [];
    for (const d of rebuildDecisions) {
      for (const [atomName, charge] of Object.entries(d.perAtomFormalCharges)) {
        const atom = frameAtoms.find((a) => a.residueKey === d.residueKey && a.name === atomName && !a.isHydrogen);
        if (!atom) continue;
        chargeUpdates.push({
          ...(atom.id > 0 ? { id: atom.id } : {}),
          name: atom.name,
          chain: atom.chain,
          resSeq: atom.resSeq,
          insCode: atom.insCode,
          altloc: atom.altloc,
          charge,
        });
      }
    }
    const charged = applyFormalChargesToSource(obj.format, stripRes.text, chargeUpdates);
    const inputAtoms = frameAtoms.filter((a) => !(rebuildKeys.has(a.residueKey) && a.isHydrogen));
    const inputKeySet = new Set(inputAtoms.map((a) => a.key));
    const inputBonds = obj.bonds.filter((b) => inputKeySet.has(b.a) && inputKeySet.has(b.b));
    const effectiveFilter = new Set(filter);
    for (const a of inputAtoms) if (rebuildKeys.has(a.residueKey)) effectiveFilter.add(a.key);

    const reportSlice: ProtonationDecision[] = [];
    const nTermSlice: NTerminusDecision[] = [];
    const warnCollector: string[] = [];
    const placements = computeHydrogens(inputAtoms, inputBonds, effectiveFilter, valenceHints, {
      warnings: warnCollector,
      nTerminus,
      nTerminusReport: nTermSlice,
      protonation: {
        overrides,
        coordinationPolicy,
        resolveSelector,
        filter: effectiveFilter,
        protonationReport: reportSlice,
      },
    });
    for (const w of warnCollector) warnings.add(w);
    protonationReport.push(...reportSlice);
    nTerminusReport.push(...nTermSlice);

    const appended = addHydrogensToSource(obj.format, charged.text, placements);
    if (appended.text === obj.sourceText) continue;
    const parsed = await ctx.parseStructure({
      objectId: obj.id,
      name: obj.name,
      format: obj.format,
      sourceText: appended.text,
      sourceUrl: obj.sourceUrl,
      sourceHash: hashText(appended.text),
      revision: obj.revision + 1,
    });
    const nextObject = parsed.object;
    nextObject.bonds = mergePreservedBonds(nextObject.bonds, obj.bonds, nextObject.byKey);
    if (obj.superpose) {
      nextObject.atoms = applyTransformToAtoms(nextObject.atoms, obj.superpose.transform);
      nextObject.byKey = new Map(nextObject.atoms.map((atom) => [atom.key, atom]));
      nextObject.superpose = obj.superpose;
    }
    const idx = state.objects.findIndex((o) => o.id === obj.id);
    if (idx < 0) throw new Error(`Object '${obj.name}' disappeared while adding hydrogens.`);
    state.objects[idx] = nextObject;
    total += appended.added;
    removedTotal += stripRes.removed;
    chargeEdits += charged.updated;
    replacedObjects++;
    touched.push(`'${obj.name}' (+${appended.added}, -${stripRes.removed} H, charges ${charged.updated})`);
    for (const warning of parsed.warnings) warnings.add(warning);
  }

  if (replacedObjects === 0) {
    return {
      status: 'noop',
      message: 'h_add: no hydrogens to add (already protonated, or no eligible C/N/O/S atoms).',
      warnings: warnings.size ? [...warnings] : undefined,
      ...(protonationReport.length ? { protonationReport } : {}),
      ...(nTerminusReport.length ? { nTerminusReport } : {}),
    };
  }
  ctx.markChanged();
  const message =
    total > 0
      ? `Added ${total} hydrogen atoms: ${touched.join(', ')}.`
      : `Updated protonation states (0 hydrogens added, ${removedTotal} removed, ${chargeEdits} formal-charge updates): ${touched.join(', ')}.`;
  return {
    status: 'ok',
    message,
    warnings: warnings.size ? [...warnings] : undefined,
    ...(protonationReport.length ? { protonationReport } : {}),
    ...(nTerminusReport.length ? { nTerminusReport } : {}),
  };
};

export { formatAtomRef };
