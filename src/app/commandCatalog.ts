import type { StudioViewState } from '@/domain/types';
import { PYMOL_COLOR_SWATCHES, REP_INFO } from '@/domain/constants';
import { PALETTE_DICT, SPECTRUM_USAGE } from '@/domain/spectrumPalettes';
import { PNG_USAGE } from '@/domain/pngOptions';
import { COLOR_THEMES } from '@/tools/colorThemes';
import { H_ADD_USAGE } from '@/commands/helpers';

/**
 * UI-side completion catalogue mirroring docs/plan-v0.4.md §7.1 and §17.1.
 * The engine's CommandRegistry is the execution authority; this catalogue only
 * drives completion candidates (command, argument position, selection/object/
 * colour context) and the help shown while typing (`syntax` + `example` mirror
 * the registry `usage` string exactly — src/tests/unit/command-bar.dom.test.tsx
 * asserts that). Unknown commands produce no candidates and are executed
 * verbatim so the engine can report a proper error.
 */

type ArgKind =
  | 'none'
  | 'pdb'
  | 'selection'
  | 'nameOrSelection'
  | 'rep'
  | 'color'
  | 'palette'
  | 'bgcolor'
  | 'name'
  | 'number'
  | 'property'
  | 'command'
  | 'choice'
  | 'spectrumExpr'
  | 'spectrumPalette';

interface ArgChoice {
  value: string;
  detail: string;
}

interface CommandSpec {
  name: string;
  stage: 'P0' | 'P1' | 'EXT';
  summary: string;
  /** Exact input format — mirrors the handler's own `Usage:` string. */
  syntax: string;
  /** One concrete line the handler accepts, shown next to the format. */
  example: string;
  args: ArgKind[];
  /** Fixed values offered for a `choice` argument position. */
  choices?: ArgChoice[];
  /** Registered, but the handler only reports "not available in this build". */
  unsupported?: boolean;
}

const P1_PROPERTIES = ['stick_radius', 'orthoscopic', 'bg_rgb'];
const SPECTRUM_EXPR_SUGGESTIONS = [
  'count',
  'b',
  'q',
  'resv',
  'resi',
  'id',
  'index',
  'chain',
  'resn',
  'name',
  'elem',
  'segi',
  'alt',
  'ss',
  'model',
];
const SPECTRUM_PALETTE_SUGGESTIONS = Array.from(new Set(['rainbow', ...Object.keys(PALETTE_DICT)]));
/** Atom-level `<rep>_color` settings accepted by `set` / `unset`. */
const REP_COLOR_PROPERTIES = [
  'cartoon_color',
  'stick_color',
  'sphere_color',
  'surface_color',
  'line_color',
  'ribbon_color',
  'label_color',
  'dot_color',
  'mesh_color',
];

export const COMMAND_SPECS: CommandSpec[] = [
  {
    name: 'fetch',
    stage: 'P0',
    summary: 'Fetch a structure from RCSB by PDB ID',
    syntax: 'fetch <pdbId|url>',
    example: 'fetch 1hsg',
    args: ['pdb'],
  },
  {
    name: 'load',
    stage: 'P0',
    summary: 'Load a local PDB / mmCIF file (no argument opens the picker)',
    syntax: 'load [url]',
    example: 'load https://files.rcsb.org/download/1ubq.pdb',
    args: ['none'],
  },
  {
    name: 'select',
    stage: 'P0',
    summary: 'Select atoms; with a name it also saves a named selection',
    syntax: 'select [name,] selection',
    example: 'select pocket, resn MK1',
    args: ['nameOrSelection', 'selection'],
  },
  {
    name: 'deselect',
    stage: 'P0',
    summary: 'Clear the current selection (no argument or "all" clears it)',
    syntax: 'deselect [selection|all]',
    example: 'deselect all',
    args: ['selection'],
  },
  {
    name: 'count_atoms',
    stage: 'P0',
    summary: 'Count atoms in a selection (defaults to all atoms)',
    syntax: 'count_atoms [selection]',
    example: 'count_atoms polymer',
    args: ['selection'],
  },
  {
    name: 'show',
    stage: 'P0',
    summary: 'Show a representation on a selection',
    syntax: 'show <cartoon|sticks|spheres|surface|lines|ribbon|labels|dots|mesh>[, <selection>]',
    example: 'show cartoon, polymer',
    args: ['rep', 'selection'],
  },
  {
    name: 'hide',
    stage: 'P0',
    summary: 'Hide a representation, or everything, on a selection',
    syntax: 'hide <representation|everything>[, <selection>]',
    example: 'hide everything',
    args: ['rep', 'selection'],
  },
  {
    name: 'show_as',
    stage: 'P0',
    summary: 'Replace representations with a single one',
    syntax: 'show_as <representation>[, <selection>]',
    example: 'show_as sticks, resn MK1',
    args: ['rep', 'selection'],
  },
  {
    name: 'as',
    stage: 'P0',
    summary: 'Alias of show_as',
    syntax: 'as <representation>[, <selection>]',
    example: 'as sticks, resn MK1',
    args: ['rep', 'selection'],
  },
  {
    name: 'color',
    stage: 'P0',
    summary: 'Apply a color or theme to a selection',
    syntax: 'color <color|theme>[, <selection>]',
    example: 'color yellow, resn MK1',
    args: ['color', 'selection'],
  },
  {
    name: 'color_deep',
    stage: 'P0',
    summary: 'Like color, but first drops the per-representation color overrides',
    syntax: 'color_deep <color|theme>[, <selection>]',
    example: 'color_deep chain',
    args: ['color', 'selection'],
  },
  {
    name: 'spectrum',
    stage: 'P0',
    summary: 'Color atoms along a palette or color list by an atom property or count',
    syntax: SPECTRUM_USAGE,
    example: 'spectrum b, rainbow, chain A',
    args: ['spectrumExpr', 'spectrumPalette', 'selection', 'number', 'number', 'choice'],
    choices: [
      { value: '0', detail: 'Color each selected atom by its value' },
      { value: '1', detail: 'byres: first selected atom sets the whole residue color' },
    ],
  },
  {
    name: 'set_color',
    stage: 'P0',
    summary: 'Define a custom named color',
    syntax: 'set_color <name>, [r, g, b] | #rrggbb | <color>',
    example: 'set_color brand, [0.20, 0.45, 0.90]',
    args: ['name', 'palette'],
  },
  {
    name: 'set_object_color',
    stage: 'P0',
    summary: 'Set only the object-level color; uncolored atoms inherit it',
    syntax: 'set_object_color <object>, <color|none|-1>',
    example: 'set_object_color 1hsg, red',
    args: ['name', 'color'],
  },
  {
    name: 'zoom',
    stage: 'P0',
    summary: 'Zoom the camera to a selection (buffer in Å)',
    syntax: 'zoom [selection[, buffer]]',
    example: 'zoom resn MK1, 4',
    args: ['selection', 'number'],
  },
  {
    name: 'center',
    stage: 'P0',
    summary: 'Center the camera on a selection without changing zoom',
    syntax: 'center [selection]',
    example: 'center chain A',
    args: ['selection'],
  },
  {
    name: 'reset',
    stage: 'P0',
    summary: 'Reset the camera',
    syntax: 'reset',
    example: 'reset',
    args: [],
  },
  {
    name: 'bg_color',
    stage: 'P0',
    summary: 'Set the viewport background color',
    syntax: 'bg_color <white|color>',
    example: 'bg_color white',
    args: ['bgcolor'],
  },
  {
    name: 'bg',
    stage: 'P0',
    summary: 'Alias of bg_color: set the viewport background color',
    syntax: 'bg <white|color>',
    example: 'bg white',
    args: ['bgcolor'],
  },
  {
    name: 'enable',
    stage: 'P0',
    summary: 'Enable visibility of a target',
    syntax: 'enable <object|selection>',
    example: 'enable 1hsg',
    args: ['selection'],
  },
  {
    name: 'disable',
    stage: 'P0',
    summary: 'Disable visibility of a target',
    syntax: 'disable <object|selection>',
    example: 'disable 1hsg',
    args: ['selection'],
  },
  {
    name: 'delete',
    stage: 'P0',
    summary: 'Delete an object, selection, measurement or overlay (all = everything)',
    syntax: 'delete <object|named selection|measurement|all>',
    example: 'delete 1hsg',
    args: ['selection'],
  },
  {
    name: 'copy',
    stage: 'P0',
    summary: 'Copy an object to a new one (optionally zoom to the copy)',
    syntax: 'copy <target>, <source>[, zoom]',
    example: 'copy ligand_copy, 1hsg',
    args: ['name', 'selection', 'choice'],
    choices: [
      { value: '0', detail: 'Keep the camera where it is (default)' },
      { value: '1', detail: 'Zoom to the new copy: copy <target>, <source>, 1' },
    ],
  },
  {
    name: 'set_name',
    stage: 'P0',
    summary: 'Rename an object or named selection',
    syntax: 'set_name <old>, <new>',
    example: 'set_name 1hsg, hiv_protease',
    args: ['name', 'name'],
  },
  {
    name: 'label',
    stage: 'P0',
    summary: 'Show or clear labels on a selection ("" clears)',
    syntax: 'label <selection>, <format>',
    example: 'label polymer, resn+resi',
    args: ['selection', 'name'],
  },
  {
    name: 'distance',
    stage: 'P0',
    summary: 'Create a distance measurement in Å',
    syntax: 'distance [name,] <selection1>, <selection2>',
    example: 'distance resi 25 and name CA, resi 30 and name CA',
    args: ['nameOrSelection', 'selection', 'selection'],
  },
  {
    name: 'angle',
    stage: 'P0',
    summary: 'Create an angle measurement (one atom per selection)',
    syntax: 'angle [name,] <selection1>, <selection2>, <selection3>',
    example: 'angle resi 25 and name N, resi 25 and name CA, resi 25 and name C',
    args: ['nameOrSelection', 'selection', 'selection', 'selection'],
  },
  {
    name: 'dihedral',
    stage: 'P0',
    summary: 'Create a dihedral measurement (one atom per selection)',
    syntax: 'dihedral [name,] <selection1>, <selection2>, <selection3>, <selection4>',
    example:
      'dihedral resi 25 and name N, resi 25 and name CA, resi 25 and name C, resi 25 and name O',
    args: ['nameOrSelection', 'selection', 'selection', 'selection', 'selection'],
  },
  {
    name: 'png',
    stage: 'P0',
    summary: 'Render the viewport to PNG with optional pixel dimensions and DPI metadata',
    syntax: PNG_USAGE,
    example: 'png figure1.png, 1200, 900',
    args: ['name', 'number', 'number', 'number', 'number'],
  },
  {
    name: 'help',
    stage: 'P0',
    summary: 'Show command help',
    syntax: 'help [command]',
    example: 'help color',
    args: ['command'],
  },
  {
    name: 'undo',
    stage: 'P0',
    summary: 'Undo the last committed command',
    syntax: 'undo',
    example: 'undo',
    args: [],
  },
  {
    name: 'redo',
    stage: 'P0',
    summary: 'Redo the last undone command',
    syntax: 'redo',
    example: 'redo',
    args: [],
  },
  {
    name: 'set',
    stage: 'P1',
    summary: 'Set a whitelisted PyMOL setting or a <rep>_color override',
    syntax:
      'set <stick_radius|orthoscopic|bg_rgb>, <value> | set <cartoon_color|stick_color|sphere_color|surface_color|line_color|ribbon_color|label_color|dot_color|mesh_color>, <color|-1>[, <selection>]',
    example: 'set stick_radius, 0.3',
    args: ['property', 'palette', 'selection'],
  },
  {
    name: 'unset',
    stage: 'P1',
    summary: 'Reset a whitelisted setting or drop a <rep>_color override',
    syntax:
      'unset <stick_radius|orthoscopic|bg_rgb> | unset <cartoon_color|stick_color|sphere_color|surface_color|line_color|ribbon_color|label_color|dot_color|mesh_color>[, <selection>]',
    example: 'unset stick_radius',
    args: ['property', 'selection'],
  },
  {
    name: 'clip',
    stage: 'P1',
    summary: 'Set clipping (off/near/far/slab/planes); distances in Å',
    syntax: 'clip off | clip near|far, <distance> | clip slab|planes, <near>, <far>',
    example: 'clip slab, 20, 60',
    args: ['choice'],
    choices: [
      { value: 'off', detail: 'Disable clipping' },
      { value: 'near', detail: 'Clip the near plane: clip near, <distance>' },
      { value: 'far', detail: 'Clip the far plane: clip far, <distance>' },
      { value: 'slab', detail: 'Clip both planes: clip slab, <near>, <far>' },
      { value: 'planes', detail: 'Clip two independent planes (near may exceed far): clip planes, <near>, <far>' },
    ],
  },
  {
    name: 'orient',
    stage: 'P1',
    summary: 'Orient the camera on a selection (principal axes on the screen axes)',
    syntax: 'orient [selection]',
    example: 'orient polymer',
    args: ['selection'],
  },
  {
    name: 'turn',
    stage: 'P1',
    summary: 'Rotate the camera around a screen axis',
    syntax: 'turn <x|y|z>, <degrees>',
    example: 'turn z, 90',
    args: ['choice', 'number'],
    choices: [
      { value: 'x', detail: 'Rotate around the screen right axis: turn x, <degrees>' },
      { value: 'y', detail: 'Rotate around the screen up axis: turn y, <degrees>' },
      { value: 'z', detail: 'Roll the view (axis out of the screen): turn z, <degrees>' },
    ],
  },
  {
    name: 'move',
    stage: 'P1',
    summary: 'Translate the camera in its own frame (Å)',
    syntax: 'move <x>, <y>, <z>',
    example: 'move 2, 0, -5',
    args: ['number', 'number', 'number'],
  },
  {
    name: 'scene',
    stage: 'P1',
    summary: 'Store, recall, rename, delete or list scenes',
    syntax: 'scene store|recall|rename|delete|list[, names]',
    example: 'scene store, front',
    args: ['choice', 'name'],
    choices: [
      { value: 'store', detail: 'Save the current view: scene store, <name>' },
      { value: 'recall', detail: 'Restore a stored view: scene recall, <name>' },
      { value: 'rename', detail: 'Rename a scene: scene rename, <old>, <new>' },
      { value: 'delete', detail: 'Delete a scene: scene delete, <name>' },
      { value: 'list', detail: 'List stored scenes' },
    ],
  },
  {
    name: 'view',
    stage: 'P1',
    summary: 'Not available in this build',
    syntax: 'view <alignment|store|recall|reset>[, args]',
    example: 'view store, v1',
    args: ['name'],
    unsupported: true,
  },
  {
    name: 'save',
    stage: 'P1',
    summary: 'Download selected atoms (default all) as a PDB or mmCIF file',
    syntax: 'save <filename.pdb|filename.cif>[, <selection>]',
    example: 'save output.pdb, polymer',
    args: ['name', 'selection'],
  },
  {
    name: 'align',
    stage: 'P1',
    summary: 'Sequence alignment + iterative Horn-Kabsch rigid fit with outlier rejection',
    syntax: 'align <mobile>, <target>[, cycles=5][, cutoff=2.0][, fit=backbone|ca]',
    example: 'align mobile, ref, cycles=5, cutoff=2.0',
    args: ['selection', 'selection'],
  },
  {
    name: 'remove',
    stage: 'P1',
    summary: 'Delete selected atoms from their owning objects',
    syntax: 'remove <selection>',
    example: 'remove solvent',
    args: ['selection'],
  },
  {
    name: 'create',
    stage: 'P1',
    summary: 'Copy selected atoms into a new structure object',
    syntax: 'create <name>, <selection>',
    example: 'create ligand_obj, organic',
    args: ['name', 'selection'],
  },
  {
    name: 'extract',
    stage: 'P1',
    summary: 'Move selected atoms into a new object and remove them from their source',
    syntax: 'extract <name>, <selection>',
    example: 'extract ligand_obj, organic',
    args: ['name', 'selection'],
  },
  {
    name: 'get_area',
    stage: 'P1',
    summary: 'Compute Shrake–Rupley surface area (Å²) with polar/apolar breakdown',
    syntax: 'get_area [selection][, solvent|molecular]',
    example: 'get_area polymer',
    args: ['selection'],
  },
  {
    name: 'clashes',
    stage: 'EXT',
    summary: 'Detect non-bonded heavy-atom steric clashes within cutoff Å',
    syntax: 'clashes [selection][, cutoff=2.2]',
    example: 'clashes all, 2.2',
    args: ['selection', 'number'],
  },
  {
    name: 'superpose',
    stage: 'EXT',
    summary: 'Rigid-fit mobile onto reference by sequence matching (MolStudio extension)',
    syntax: 'superpose <mobile>, <reference>[, fit=backbone|ca]',
    example: 'superpose 1ubq, 1hsg, fit=ca',
    args: ['name', 'name', 'choice'],
    choices: [
      { value: 'fit=backbone', detail: 'Fit on backbone atoms (default)' },
      { value: 'fit=ca', detail: 'Fit on CA atoms only' },
    ],
  },
  {
    name: 'interactions',
    stage: 'EXT',
    summary: 'Analyze ligand contacts (MolStudio extension): Mol* native engine or geometric screen',
    syntax:
      'interactions [selection[, cutoff]] [engine=native|geometric] [scope=reference-objects|all-objects]',
    example: 'interactions resn MK1, 5',
    args: ['selection', 'number', 'choice'],
    choices: [
      { value: 'engine=native', detail: 'Mol* native non-covalent interaction providers (needs a viewer)' },
      { value: 'engine=geometric', detail: 'Heavy-atom geometric screen; rows are candidates' },
      { value: 'scope=reference-objects', detail: 'Default: search the environment inside the ligand object(s)' },
      { value: 'scope=all-objects', detail: 'Search every loaded object in a shared coordinate frame (engine=geometric only)' },
    ],
  },
  {
    name: 'pocket',
    stage: 'EXT',
    summary: 'Compute the ligand neighbourhood around a selection (MolStudio extension)',
    syntax: 'pocket [selection[, cutoff]] [scope=reference-objects|all-objects]',
    example: 'pocket resn MK1, 5',
    args: ['selection', 'number', 'choice'],
    choices: [
      { value: 'scope=reference-objects', detail: 'Default: search the environment inside the reference object(s)' },
      { value: 'scope=all-objects', detail: 'Search every loaded object in a shared coordinate frame' },
    ],
  },
  {
    name: 'style',
    stage: 'EXT',
    summary: 'Apply a lighting or background preset (MolStudio extension)',
    syntax: 'style <lighting|background>, <value>',
    example: 'style lighting, default',
    args: ['choice'],
    choices: [
      { value: 'lighting', detail: 'ChimeraX: default, simple, full, soft, gentle, flat; legacy: classic, outline, soft-shadows, publication' },
      { value: 'background', detail: 'white, a palette name or #rrggbb' },
    ],
  },
  {
    name: 'lighting',
    stage: 'EXT',
    summary: 'Apply a ChimeraX lighting preset or report current lighting (extension)',
    syntax: 'lighting [default|simple|full|soft|gentle|flat]',
    example: 'lighting simple',
    args: ['choice'],
    choices: [
      { value: 'default', detail: 'Reset key/fill/ambient intensities, directions and colors to ChimeraX defaults (silhouette toggle unchanged)' },
      { value: 'simple', detail: 'Key 1.0, fill 0.5, ambient 0.4, no shadows; keeps light directions/colors' },
      { value: 'full', detail: 'Direct and ambient shadows, key 0.7, fill 0.3, ambient 0.8' },
      { value: 'soft', detail: 'Ambient-only 1.5 with soft ambient occlusion' },
      { value: 'gentle', detail: 'Ambient-only 1.5 with gentler, broader occlusion' },
      { value: 'flat', detail: 'Ambient-only 1.45 with silhouettes enabled (ChimeraX Flat)' },
    ],
  },
  {
    name: 'h_add',
    stage: 'EXT',
    summary: 'Add hydrogens (pH 7 templates + metal heuristics + protonation=<rules> + n_terminus=<auto|force-terminal|non-terminal>, MolStudio extension)',
    syntax: H_ADD_USAGE,
    example: 'h_add polymer, protonation=chain A and resi 94:HID',
    args: ['selection'],
  },
  {
    name: 'tmol',
    stage: 'EXT',
    summary: 'Run Rosetta TMol jobs on the MolStudio provider (MolStudio extension)',
    syntax:
      'tmol <score|gradients|repack|minimize|relax|mutate|batch|attach|inspect|capabilities|backend|cancel|undo|redo|show|revisions|color|jobs|compare> [object[, key=value ...]]',
    example: 'tmol mutate 1hsg, mutations=A:25:VAL, seed=7',
    args: ['choice'],
    choices: [
      { value: 'score', detail: 'Score the structure (beta2016 terms per residue)' },
      { value: 'gradients', detail: 'Per-residue gradient norms of the score' },
      { value: 'repack', detail: 'Repack side chains (residues, all)' },
      { value: 'minimize', detail: 'Minimize (space, iterations, residues)' },
      { value: 'relax', detail: 'Fast relax (repeats, iterations, residues)' },
      { value: 'mutate', detail: 'Substitute residues and repack (mutations, shell)' },
      {
        value: 'batch',
        detail: 'One score/gradients operation over several inputs (action, atoms)',
      },
      { value: 'inspect', detail: 'Pre-flight the structure before a job' },
      { value: 'capabilities', detail: 'Backend version, operations and device' },
      { value: 'backend', detail: 'backend <url> | off' },
      { value: 'cancel', detail: 'Cancel the running job' },
      { value: 'undo', detail: 'Step back through verified revisions' },
      { value: 'redo', detail: 'Step forward through verified revisions' },
      { value: 'show', detail: 'show revision=<n>' },
      { value: 'revisions', detail: 'List the revision history' },
      { value: 'color', detail: 'Colour residues by score (range=<v> | off)' },
      { value: 'jobs', detail: 'Provider job history (limit, offset, state)' },
      {
        value: 'compare',
        detail: 'Compare the revision on display with another one (revision, range)',
      },
    ],
  },
];

const SPEC_BY_NAME = new Map(COMMAND_SPECS.map((spec) => [spec.name, spec]));

/** UI-side lookup of a catalogue entry (the engine registry stays the authority). */
export function getCatalogSpec(name: string): CommandSpec | undefined {
  return SPEC_BY_NAME.get(name.trim().toLowerCase());
}

export type CommandSpecEntry = CommandSpec;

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
  /** Input format of the command (command candidates only). */
  syntax?: string;
  /** One runnable example line (command candidates only). */
  example?: string;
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
      tag: spec.unsupported
        ? 'n/a'
        : spec.stage === 'P0'
          ? undefined
          : spec.stage === 'EXT'
            ? 'ext'
            : 'P1',
      kind: 'command' as const,
      syntax: spec.syntax,
      example: spec.example,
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

/** Color themes accepted by `color` / `color_deep` (src/tools/colorThemes.ts). */
function themeItems(token: string): CompletionItem[] {
  const query = token.toLowerCase();
  return COLOR_THEMES.filter((theme) => theme.startsWith(query)).map((theme) => ({
    value: theme,
    label: theme,
    detail: 'Theme',
    kind: 'keyword' as const,
  }));
}

function propertyItems(token: string): CompletionItem[] {
  const query = token.toLowerCase();
  const global = P1_PROPERTIES.filter((name) => name.startsWith(query)).map((name) => ({
    value: name,
    label: name,
    detail: 'Global',
    tag: 'P1',
    kind: 'property' as const,
  }));
  const repColor = REP_COLOR_PROPERTIES.filter((name) => name.startsWith(query)).map((name) => ({
    value: name,
    label: name,
    detail: 'Rep color',
    tag: 'P1',
    kind: 'property' as const,
  }));
  return [...global, ...repColor];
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
  if (argKind === 'selection' || argKind === 'nameOrSelection') {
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
    case 'nameOrSelection':
      return selectionItems(state, token);
    case 'rep':
      return repItems(token);
    case 'color':
      return [...themeItems(token), ...colorItems(token, 'color')];
    case 'palette':
    case 'bgcolor':
      return colorItems(token, 'color');
    case 'property':
      return propertyItems(token);
    case 'command':
      return commandPositionItems(token);
    case 'choice':
      return (spec.choices ?? [])
        .filter((choice) => choice.value.toLowerCase().startsWith(query))
        .map((choice) => ({
          value: choice.value,
          label: choice.value,
          detail: choice.detail,
          kind: 'keyword' as const,
        }));
    case 'spectrumExpr':
      return SPECTRUM_EXPR_SUGGESTIONS.filter((item) => item.startsWith(query)).map((item) => ({
        value: item,
        label: item,
        detail: 'Spectrum expression',
        kind: 'keyword' as const,
      }));
    case 'spectrumPalette':
      return SPECTRUM_PALETTE_SUGGESTIONS.filter((item) => item.toLowerCase().startsWith(query)).map(
        (item) => ({
          value: item,
          label: item,
          detail: 'Spectrum palette',
          kind: 'keyword' as const,
        }),
      );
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

interface LineScan {
  start: number;
  end: number;
  token: string;
  prefix: string;
  commandName: string | null;
  atCommandPosition: boolean;
  argIndex: number;
}

/** Splits the line around the caret: current token, command and argument index. */
function scanLine(line: string, cursor: number): LineScan {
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
  const between = commandMatch ? line.slice(commandMatch[0].length, start) : '';

  return {
    start,
    end,
    token,
    prefix,
    commandName: commandMatch ? commandMatch[1].toLowerCase() : null,
    atCommandPosition,
    argIndex: countTopLevelCommas(between),
  };
}

export function getCompletions(line: string, cursor: number, state: StudioViewState): CompletionResult {
  const scan = scanLine(line, cursor);
  const { start, end, token, prefix, atCommandPosition } = scan;

  if (atCommandPosition) {
    return { start, end, items: commandPositionItems(token) };
  }

  const spec = scan.commandName ? SPEC_BY_NAME.get(scan.commandName) : undefined;
  if (!spec) return { start, end, items: [] };

  return { start, end, items: argItems(spec, scan.argIndex, token, prefix, state) };
}

export interface CommandHelp {
  spec: CommandSpec;
  /** True while the caret still sits on the command name itself. */
  atCommandPosition: boolean;
  /** 0-based index of the argument the caret sits in. */
  argIndex: number;
}

/**
 * Catalogue entry for the command being typed, so the bar can show its exact
 * input format, description and example. Unknown commands return null (the
 * engine then reports the real error).
 */
export function describeCommand(line: string, cursor: number): CommandHelp | null {
  const scan = scanLine(line, cursor);
  if (!scan.commandName) return null;
  const spec = SPEC_BY_NAME.get(scan.commandName);
  if (!spec) return null;
  return { spec, atCommandPosition: scan.atCommandPosition, argIndex: scan.argIndex };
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
