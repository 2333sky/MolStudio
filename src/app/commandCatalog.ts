import type { StudioViewState } from '@/domain/types';
import { PYMOL_COLOR_SWATCHES, REP_INFO } from '@/domain/constants';

/**
 * UI-side completion catalogue mirroring docs/plan-v0.4.md §7.1 and §17.1.
 * The engine's CommandRegistry is the execution authority; this catalogue only
 * drives completion candidates (command, argument position, selection/object/
 * colour context). Unknown commands produce no candidates and are executed
 * verbatim so the engine can report a proper error.
 */

type ArgKind =
  | 'none'
  | 'pdb'
  | 'selection'
  | 'rep'
  | 'color'
  | 'bgcolor'
  | 'name'
  | 'number'
  | 'property';

interface CommandSpec {
  name: string;
  stage: 'P0' | 'P1' | 'EXT';
  summary: string;
  args: ArgKind[];
}

const P1_PROPERTIES = ['stick_radius', 'orthoscopic', 'bg_rgb'];

export const COMMAND_SPECS: CommandSpec[] = [
  { name: 'fetch', stage: 'P0', summary: 'Fetch a structure from RCSB by PDB ID', args: ['pdb'] },
  { name: 'load', stage: 'P0', summary: 'Load a local PDB / mmCIF file', args: ['none'] },
  { name: 'select', stage: 'P0', summary: 'Save the current selection as a named selection', args: ['name', 'selection'] },
  { name: 'deselect', stage: 'P0', summary: 'Clear the current selection', args: ['selection'] },
  { name: 'count_atoms', stage: 'P0', summary: 'Count atoms in a selection', args: ['selection'] },
  { name: 'show', stage: 'P0', summary: 'Show a representation on a selection', args: ['rep', 'selection'] },
  { name: 'hide', stage: 'P0', summary: 'Hide a representation on a selection', args: ['rep', 'selection'] },
  { name: 'show_as', stage: 'P0', summary: 'Replace representations with a single one', args: ['rep', 'selection'] },
  { name: 'as', stage: 'P0', summary: 'Alias of show_as', args: ['rep', 'selection'] },
  { name: 'color', stage: 'P0', summary: 'Apply a color to a selection', args: ['color', 'selection'] },
  { name: 'set_color', stage: 'P0', summary: 'Define a custom color', args: ['name'] },
  { name: 'zoom', stage: 'P0', summary: 'Zoom the camera to a selection', args: ['selection', 'number'] },
  { name: 'center', stage: 'P0', summary: 'Center the camera on a selection', args: ['selection'] },
  { name: 'reset', stage: 'P0', summary: 'Reset the camera', args: [] },
  { name: 'bg_color', stage: 'P0', summary: 'Set the viewport background color', args: ['bgcolor'] },
  { name: 'enable', stage: 'P0', summary: 'Enable visibility of a target', args: ['selection'] },
  { name: 'disable', stage: 'P0', summary: 'Disable visibility of a target', args: ['selection'] },
  { name: 'delete', stage: 'P0', summary: 'Delete an object, selection, measurement or overlay', args: ['selection'] },
  { name: 'set_name', stage: 'P0', summary: 'Rename a selection', args: ['name', 'selection'] },
  { name: 'label', stage: 'P0', summary: 'Show or clear labels on a selection', args: ['selection', 'name'] },
  { name: 'distance', stage: 'P0', summary: 'Create a distance measurement', args: ['name', 'selection', 'selection'] },
  { name: 'angle', stage: 'P0', summary: 'Create an angle measurement', args: ['name', 'selection', 'selection', 'selection'] },
  { name: 'dihedral', stage: 'P0', summary: 'Create a dihedral measurement', args: ['name', 'selection', 'selection', 'selection', 'selection'] },
  { name: 'png', stage: 'P0', summary: 'Render the current viewport to PNG', args: ['name'] },
  { name: 'help', stage: 'P0', summary: 'Show command help', args: ['none'] },
  { name: 'undo', stage: 'P0', summary: 'Undo the last committed command', args: [] },
  { name: 'redo', stage: 'P0', summary: 'Redo the last undone command', args: [] },
  { name: 'set', stage: 'P1', summary: 'Set a whitelisted PyMOL setting (stick_radius, orthoscopic, bg_rgb)', args: ['property'] },
  { name: 'unset', stage: 'P1', summary: 'Reset a whitelisted setting', args: ['property'] },
  { name: 'clip', stage: 'P1', summary: 'Set clipping (off/near/far/slab)', args: [] },
  { name: 'orient', stage: 'P1', summary: 'Not available in this build', args: ['selection'] },
  { name: 'scene', stage: 'P1', summary: 'Store, recall, rename, delete or list scenes', args: ['name'] },
  { name: 'view', stage: 'P1', summary: 'Not available in this build', args: ['name'] },
  { name: 'save', stage: 'P1', summary: 'Not available in this build', args: ['name'] },
  { name: 'align', stage: 'P1', summary: 'Not available in this build', args: ['selection', 'selection'] },
  { name: 'superpose', stage: 'EXT', summary: 'Rigid-fit mobile onto reference by sequence matching (MolStudio extension)', args: ['name', 'name'] },
  { name: 'interactions', stage: 'EXT', summary: 'Analyze ligand interactions (MolStudio extension)', args: ['selection'] },
  { name: 'pocket', stage: 'EXT', summary: 'Compute a binding pocket around a selection (MolStudio extension)', args: ['selection'] },
  { name: 'style', stage: 'EXT', summary: 'Apply a scene style preset (MolStudio extension)', args: [] },
  { name: 'h_add', stage: 'EXT', summary: 'Add hydrogens (pH 7 templates + valence rules, MolStudio extension)', args: ['selection'] },
];

const SPEC_BY_NAME = new Map(COMMAND_SPECS.map((spec) => [spec.name, spec]));

export type CompletionKind =
  | 'command'
  | 'rep'
  | 'color'
  | 'selection'
  | 'object'
  | 'keyword'
  | 'chain'
  | 'resn'
  | 'property'
  | 'pdb';

export interface CompletionItem {
  value: string;
  label: string;
  detail?: string;
  tag?: string;
  kind: CompletionKind;
}

export interface CompletionResult {
  start: number;
  end: number;
  items: CompletionItem[];
}

const TOKEN_DELIMITERS = /[\s,()]/;
const SELECTION_KEYWORDS: Array<{ value: string; detail: string }> = [
  { value: 'all', detail: 'Everything in the session' },
  { value: 'polymer', detail: 'Polymer atoms (protein / nucleic acid)' },
  { value: 'organic', detail: 'Organic ligands and non-polymer residues' },
  { value: 'solvent', detail: 'Water and solvent atoms' },
];
const EXAMPLE_PDBS = ['1hsg', '1ubq', '4hhb', '2ptc'];

function isDelimiter(char: string): boolean {
  return TOKEN_DELIMITERS.test(char);
}

function countTopLevelCommas(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  let commas = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote && text[index - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) commas += 1;
  }
  return commas;
}

function commandPositionItems(token: string): CompletionItem[] {
  const query = token.toLowerCase();
  const stageOrder: Record<CommandSpec['stage'], number> = { P0: 0, EXT: 1, P1: 2 };
  return COMMAND_SPECS.filter((spec) => spec.name.startsWith(query))
    .slice()
    .sort((a, b) => stageOrder[a.stage] - stageOrder[b.stage] || a.name.localeCompare(b.name))
    .map((spec) => ({
      value: spec.name,
      label: spec.name,
      detail: spec.summary,
      tag: spec.stage === 'P0' ? undefined : spec.stage === 'EXT' ? 'ext' : 'P1',
      kind: 'command' as const,
    }));
}

function selectionItems(state: StudioViewState, token: string): CompletionItem[] {
  const query = token.toLowerCase();
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  const push = (item: CompletionItem) => {
    const key = item.value.toLowerCase();
    if (seen.has(key)) return;
    if (query && !key.startsWith(query)) return;
    seen.add(key);
    items.push(item);
  };

  for (const selection of state.namedSelections) {
    push({
      value: selection.name,
      label: selection.name,
      detail: `Named selection · ${selection.residueCount} res · ${selection.atomCount} atoms`,
      kind: 'selection',
    });
  }
  push({ value: 'sele', label: 'sele', detail: 'Current selection', kind: 'selection' });
  for (const object of state.objects) {
    push({
      value: object.name,
      label: object.name,
      detail: `Object · ${object.atomCount} atoms · ${object.residueCount} res`,
      kind: 'object',
    });
  }
  for (const keyword of SELECTION_KEYWORDS) {
    push({ value: keyword.value, label: keyword.value, detail: keyword.detail, kind: 'keyword' });
  }
  return items;
}

function repItems(token: string): CompletionItem[] {
  const query = token.toLowerCase();
  return REP_INFO.filter(
    (rep) => rep.kind.startsWith(query) || rep.label.toLowerCase().startsWith(query),
  ).map((rep) => ({
    value: rep.kind,
    label: rep.kind,
    detail: rep.hint,
    kind: 'rep' as const,
  }));
}

function colorItems(token: string, kind: CompletionKind): CompletionItem[] {
  const query = token.toLowerCase();
  return PYMOL_COLOR_SWATCHES.filter(
    (color) => color.name.startsWith(query) || color.label.toLowerCase().startsWith(query),
  ).map((color) => ({
    value: color.name,
    label: color.name,
    detail: `${color.label} · ${color.hex}`,
    kind,
  }));
}

function propertyItems(token: string): CompletionItem[] {
  const query = token.toLowerCase();
  return P1_PROPERTIES.filter((name) => name.startsWith(query)).map((name) => ({
    value: name,
    label: name,
    detail: 'P1 property',
    tag: 'P1',
    kind: 'property' as const,
  }));
}

function argItems(
  spec: CommandSpec,
  argIndex: number,
  token: string,
  prefix: string,
  state: StudioViewState,
): CompletionItem[] {
  const argKind = spec.args[argIndex];
  if (!argKind || argKind === 'none' || argKind === 'name' || argKind === 'number') return [];
  const query = token.toLowerCase();

  // Context-sensitive selection tokens: `chain A`, `resn MK1`.
  if (argKind === 'selection') {
    if (/(?:^|[\s(])chain\s+$/i.test(prefix)) {
      const seen = new Set<string>();
      const items: CompletionItem[] = [];
      for (const object of state.objects) {
        for (const chain of object.chains) {
          if (seen.has(chain)) continue;
          seen.add(chain);
          items.push({
            value: chain,
            label: chain,
            detail: `Chain · ${object.name}`,
            kind: 'chain' as const,
          });
        }
      }
      return items.filter((item) => item.value.toLowerCase().startsWith(query));
    }
    if (/(?:^|[\s(])resn\s+$/i.test(prefix)) {
      const seen = new Set<string>();
      const items: CompletionItem[] = [];
      for (const object of state.objects) {
        for (const lig of object.ligandInstances) {
          if (seen.has(lig.resn)) continue;
          seen.add(lig.resn);
          items.push({
            value: lig.resn,
            label: lig.resn,
            detail: `Ligand residue name · ${object.name}`,
            kind: 'resn' as const,
          });
        }
      }
      return items.filter((item) => item.value.toLowerCase().startsWith(query));
    }
  }

  switch (argKind) {
    case 'selection':
      return selectionItems(state, token);
    case 'rep':
      return repItems(token);
    case 'color':
      return colorItems(token, 'color');
    case 'bgcolor':
      return colorItems(token, 'color');
    case 'property':
      return propertyItems(token);
    case 'pdb':
      return EXAMPLE_PDBS.filter((id) => id.startsWith(query)).map((id) => ({
        value: id,
        label: id,
        detail: 'Example PDB ID',
        kind: 'pdb' as const,
      }));
    default:
      return [];
  }
}

export function getCompletions(line: string, cursor: number, state: StudioViewState): CompletionResult {
  const clamped = Math.max(0, Math.min(cursor, line.length));
  let start = clamped;
  let end = clamped;
  while (start > 0 && !isDelimiter(line[start - 1])) start -= 1;
  while (end < line.length && !isDelimiter(line[end])) end += 1;
  const token = line.slice(start, end);
  const prefix = line.slice(0, start);

  const commandMatch = /^\s*(\S+)/.exec(line);
  const atCommandPosition =
    !commandMatch || (start <= commandMatch[0].length && /^\s*$/.test(line.slice(0, start)));

  if (atCommandPosition) {
    return { start, end, items: commandPositionItems(token) };
  }

  const commandName = commandMatch[1].toLowerCase();
  const spec = SPEC_BY_NAME.get(commandName);
  if (!spec) return { start, end, items: [] };

  const between = line.slice(commandMatch[0].length, start);
  const argIndex = countTopLevelCommas(between);
  return { start, end, items: argItems(spec, argIndex, token, prefix, state) };
}

/** Replaces the token range with the given completion value. */
export function applyCompletion(
  line: string,
  completion: { start: number; end: number },
  item: CompletionItem,
): { line: string; cursor: number } {
  const suffix = line.slice(completion.end);
  let inserted = item.value;
  // Offer a trailing space after a bare command name when nothing follows yet.
  if (item.kind === 'command' && suffix.trim().length === 0 && !line.slice(completion.end).length) {
    inserted = `${item.value} `;
  }
  const nextLine = line.slice(0, completion.start) + inserted + suffix;
  return { line: nextLine, cursor: completion.start + inserted.length };
}
