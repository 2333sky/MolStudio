import type { CommandContext, CommandHandler, CommandSpec } from './context';
import {
  angleHandler,
  dihedralHandler,
  distanceHandler,
  interactionsHandler,
  pocketHandler,
} from './handlers/analysis';
import {
  bgColorHandler,
  centerHandler,
  colorDeepHandler,
  colorHandler,
  copyHandler,
  countAtomsHandler,
  deleteHandler,
  deselectHandler,
  disableHandler,
  enableHandler,
  hAddHandler,
  hideHandler,
  labelHandler,
  lightingHandler,
  resetHandler,
  selectHandler,
  setColorHandler,
  setNameHandler,
  setObjectColorHandler,
  showAsHandler,
  showHandler,
  styleHandler,
  zoomHandler,
} from './handlers/display';
import {
  buildHelpMessage,
  fetchHandler,
  loadHandler,
  pngHandler,
  redoHandler,
  undoHandler,
} from './handlers/system';
import {
  clipHandler,
  sceneHandler,
  setHandler,
  superposeHandler,
  unsetHandler,
} from './handlers/p1';
import { moveHandler, orientHandler, turnHandler } from './handlers/camera';
import {
  alignHandler,
  clashesHandler,
  createHandler,
  extractHandler,
  getAreaHandler,
  removeHandler,
  saveHandler,
} from './handlers/pymolOps';
import { tmolCommandSpec } from './handlers/tmol';
import { spectrumHandler } from './handlers/spectrum';
import { PNG_USAGE } from '../domain/pngOptions';
import { SPECTRUM_USAGE } from '../domain/spectrumPalettes';
import { H_ADD_USAGE } from './helpers';

function unsupportedHandler(name: string): CommandHandler {
  return () => {
    throw new Error(
      `${name} is not available in this build. Implemented: P0 commands, P1 set/unset (whitelist), clip and scene, plus the superpose, pocket, interactions and style extensions.`,
    );
  };
}

const helpHandler: CommandHandler = (ctx, args) => {
  void ctx;
  if (args.length > 1) throw new Error('Usage: help [command]');
  return {
    status: 'ok',
    message: buildHelpMessage(COMMAND_SPECS, args.length === 1 ? args[0] : undefined),
  };
};

export const COMMAND_SPECS: CommandSpec[] = [
  {
    name: 'fetch',
    usage: 'fetch <pdbId|url>',
    summary: 'Download a structure from RCSB (4-character ID) or an http(s) URL and load it as a new object.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: fetchHandler,
  },
  {
    name: 'load',
    usage: 'load [url]',
    summary: 'Load a structure: with no argument opens the local PDB/mmCIF file picker; with a URL downloads it.',
    compatibility: 'extension',
    phase: 'p0',
    handler: loadHandler,
  },
  {
    name: 'select',
    usage: 'select [name,] selection',
    summary: 'Select atoms: with one argument sets (sele); with a name saves a named selection without changing (sele).',
    compatibility: 'exact',
    phase: 'p0',
    handler: selectHandler,
  },
  {
    name: 'deselect',
    usage: 'deselect [selection|all]',
    summary: 'Remove atoms from the current selection (no argument or "all" clears it). PyMOL deselect only hides the selection; clearing is a MolStudio extension.',
    compatibility: 'extension',
    phase: 'p0',
    handler: deselectHandler,
  },
  {
    name: 'count_atoms',
    usage: 'count_atoms [selection]',
    summary: 'Count atoms and residues in a selection (defaults to all atoms, like PyMOL).',
    compatibility: 'exact',
    phase: 'p0',
    handler: countAtomsHandler,
  },
  {
    name: 'show',
    usage: 'show <cartoon|sticks|spheres|surface|lines|ribbon|labels|dots|mesh>[, <selection>]',
    summary: 'Add a representation to the mask for the selected atoms (union; idempotent).',
    compatibility: 'approximate',
    phase: 'p0',
    handler: showHandler,
  },
  {
    name: 'hide',
    usage: 'hide <representation|everything>[, <selection>]',
    summary: 'Remove representation assignments for the selected atoms, or clear all masks with "everything".',
    compatibility: 'exact',
    phase: 'p0',
    handler: hideHandler,
  },
  {
    name: 'show_as',
    usage: 'show_as <representation>[, <selection>]',
    summary: 'Replace all other representation assignments on the selected atoms with one representation.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: showAsHandler,
  },
  {
    name: 'as',
    usage: 'as <representation>[, <selection>]',
    summary: 'Compatibility alias of show_as: replace the representation of the selected atoms.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: showAsHandler,
  },
  {
    name: 'color',
    usage: 'color <color|theme>[, <selection>]',
    summary:
      'Color atoms (palette name, custom set_color name, #rrggbb, or a theme: chain, element, ss, bfactor, plddt, spectrum, segi, auto, area_molecular, area_solvent; latest assignment wins). A plain object-name or `all` target also sets the object-level color; a trailing flags argument (0x1) sets only the object color.',
    compatibility: 'exact',
    phase: 'p0',
    handler: colorHandler,
  },
  {
    name: 'color_deep',
    usage: 'color_deep <color|theme>[, <selection>]',
    summary:
      'Like color, but first clears the atom-level <rep>_color overrides on the selection so every representation shows the new atom color. A plain object-name or `all` target (the default) also sets the object-level color.',
    compatibility: 'exact',
    phase: 'p0',
    handler: colorDeepHandler,
  },
  {
    name: 'spectrum',
    usage: SPECTRUM_USAGE,
    summary:
      'Color a selection along a palette or a space-separated color list by an atom property or count. Supports byres and hls/hsv/rgb interpolation (continuous path); partial/formal charge (pc/fc) are unsupported.',
    compatibility: 'approximate',
    phase: 'p0',
    details:
      'Supported expressions: count, b, q, resv (alias resi), id, index, chain, resn, name, elem, segi, alt, ss, model (arbitrary Python arithmetic expressions are not supported). Like PyMOL, uses the discrete palette path when palette is a palette_dict shortcut and expression is alphabetic; otherwise uses spectrumany color-list interpolation (ignores byres). Colors atom layers only; pc/fc throw because atoms carry no charge fields.',
    handler: spectrumHandler,
  },
  {
    name: 'set_color',
    usage: 'set_color <name>, [r, g, b] | #rrggbb | <color>',
    summary: 'Define a custom named color (RGB components in 0..1, hex, or copy an existing color).',
    compatibility: 'approximate',
    phase: 'p0',
    handler: setColorHandler,
  },
  {
    name: 'set_object_color',
    usage: 'set_object_color <object>, <color|none|-1>',
    summary:
      "Set only the object's PyMOL object-level color (CObject::Color): atoms without an atom color inherit it, atom colors and <rep>_color overrides still win. `none`/`-1`/`default` clears it.",
    compatibility: 'approximate',
    phase: 'p0',
    handler: setObjectColorHandler,
  },
  {
    name: 'zoom',
    usage: 'zoom [selection[, buffer]]',
    summary: 'Move the camera to frame a selection with an optional buffer in Å.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: zoomHandler,
  },
  {
    name: 'center',
    usage: 'center [selection]',
    summary: 'Center the camera on a selection without changing zoom.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: centerHandler,
  },
  {
    name: 'reset',
    usage: 'reset',
    summary: 'Reset the camera to its initial snapshot.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: resetHandler,
  },
  {
    name: 'bg_color',
    usage: 'bg_color <white|color>',
    summary: 'Set the viewport background to white or a palette/hex color.',
    compatibility: 'exact',
    phase: 'p0',
    handler: bgColorHandler,
  },
  {
    name: 'bg',
    usage: 'bg <white|color>',
    summary:
      "PyMOL alias of bg_color: set the viewport background to white or a palette/hex color. Same handler, argument forms and errors as bg_color.",
    compatibility: 'approximate',
    phase: 'p0',
    handler: bgColorHandler,
  },
  {
    name: 'enable',
    usage: 'enable <object|selection>',
    summary: 'Make matching objects visible without touching their representation masks.',
    compatibility: 'exact',
    phase: 'p0',
    handler: enableHandler,
  },
  {
    name: 'disable',
    usage: 'disable <object|selection>',
    summary: 'Hide matching objects without touching their representation masks.',
    compatibility: 'exact',
    phase: 'p0',
    handler: disableHandler,
  },
  {
    name: 'delete',
    usage: 'delete <object|named selection|measurement|all>',
    summary: 'Delete an object (with its masks, colors, labels and dependent results), a named selection definition, a measurement by name (removes its 3D annotation and result), or everything with `all`.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: deleteHandler,
  },
  {
    name: 'copy',
    usage: 'copy <target>, <source>[, zoom]',
    summary:
      'Create a new object that is an identical copy of an existing object (atoms, representations, colors, labels); the optional zoom flag (0/1) frames the copy.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: copyHandler,
  },
  {
    name: 'set_name',
    usage: 'set_name <old>, <new>',
    summary: 'Rename an object or named selection (the stable object id used by selection paths does not change).',
    compatibility: 'approximate',
    phase: 'p0',
    handler: setNameHandler,
  },
  {
    name: 'label',
    usage: 'label <selection>, <format>',
    summary: 'Attach atom labels from a field expression (resn+resi, name, "text %s" % (resn, resi)); "" clears.',
    compatibility: 'approximate',
    phase: 'p0',
    details:
      'Supported fields: resn, resi, chain, name, elem, object, b, q, oneletter. Format forms: field expression joined with +, quoted literal, PyMOL-style template "..." % (field, ...) with %s/%d/%i/%f/%g, or "" to clear. Use sele for the current selection.',
    handler: labelHandler,
  },
  {
    name: 'distance',
    usage: 'distance [name,] <selection1>, <selection2>',
    summary: 'Measure a distance in Å (closest pair when either selection has multiple atoms) and add a result + overlay.',
    compatibility: 'exact',
    phase: 'p0',
    handler: distanceHandler,
  },
  {
    name: 'angle',
    usage: 'angle [name,] <selection1>, <selection2>, <selection3>',
    summary: 'Measure an angle in degrees from three single-atom selections.',
    compatibility: 'exact',
    phase: 'p0',
    handler: angleHandler,
  },
  {
    name: 'dihedral',
    usage: 'dihedral [name,] <selection1>, <selection2>, <selection3>, <selection4>',
    summary: 'Measure a signed dihedral angle in degrees from four single-atom selections.',
    compatibility: 'exact',
    phase: 'p0',
    handler: dihedralHandler,
  },
  {
    name: 'png',
    usage: PNG_USAGE,
    summary:
      'Capture the viewport to a PNG file. Width/height accept px or in/mm/cm with dpi (one dimension keeps the viewport aspect ratio) and dpi embeds pHYs resolution metadata; ray tracing (ray=1) is not supported.',
    compatibility: 'approximate',
    phase: 'p0',
    handler: pngHandler,
  },
  {
    name: 'help',
    usage: 'help [command]',
    summary: 'List supported commands or describe one command and its compatibility tag.',
    compatibility: 'extension',
    phase: 'p0',
    handler: helpHandler,
  },
  {
    name: 'undo',
    usage: 'undo',
    summary: 'Undo the last committed change (MolStudio command history; not PyMOL conformation undo).',
    compatibility: 'extension',
    phase: 'p0',
    handler: undoHandler,
  },
  {
    name: 'redo',
    usage: 'redo',
    summary: 'Redo the last undone change (MolStudio command history; not PyMOL conformation redo).',
    compatibility: 'extension',
    phase: 'p0',
    handler: redoHandler,
  },
  // Extensions beyond classic PyMOL commands.
  {
    name: 'pocket',
    usage: 'pocket [selection[, cutoff]] [scope=reference-objects|all-objects]',
    summary:
      'Ligand neighbourhood: residues around the reference selection (default current selection, 5 Å, heavy atoms, byres). The environment is searched inside the reference object(s); add all_objects to search every loaded object in a shared coordinate frame.',
    compatibility: 'extension',
    phase: 'extension',
    handler: pocketHandler,
  },
  {
    name: 'interactions',
    usage:
      'interactions [selection[, cutoff]] [engine=native|geometric] [scope=reference-objects|all-objects]',
    summary:
      'Ligand contacts around the ligand selection. engine=native uses the Mol* native non-covalent interaction providers (needs a mounted viewer, per-provider thresholds); engine=geometric uses the heavy-atom geometric screen, whose rows are candidates (salt bridge, H-bond, hydrophobic). By default only the object carrying the ligand is searched; scope=all-objects needs engine=geometric and assumes a shared coordinate frame.',
    compatibility: 'extension',
    phase: 'extension',
    handler: interactionsHandler,
  },
  {
    name: 'style',
    usage: 'style <lighting|background>, <value>',
    summary:
      'Set the lighting preset (ChimeraX default, simple, full, soft, gentle, flat or chimerax-* ids; legacy classic, outline, soft-shadows, publication) or background (white, palette or #rrggbb).',
    compatibility: 'extension',
    phase: 'extension',
    handler: styleHandler,
  },
  {
    name: 'lighting',
    usage: 'lighting [default|simple|full|soft|gentle|flat]',
    summary:
      'ChimeraX lighting preset command: apply one of the 6 ChimeraX lighting presets (default, simple, full, soft, gentle, flat; flat enables silhouettes) or print the current lighting summary when called without arguments.',
    compatibility: 'extension',
    phase: 'extension',
    handler: lightingHandler,
  },
  {
    name: 'h_add',
    usage: H_ADD_USAGE,
    summary: 'Add hydrogen atoms (pH 7 templates, metal-coordination heuristics, optional protonation=<rules> and n_terminus=<policy>; heuristic, not a pKa solver).',
    compatibility: 'extension',
    phase: 'extension',
    details:
      'Protonates the heavy atoms matched by the selection (default all) in whole objects: template protonation for the 20 standard amino acids (charged LYS/ARG/N-terminus, neutral ASP/GLU/C-terminus, HIS on NE2), metal-coordination-aware HIS tautomers (HID when NE2 coordinates, HIE when ND1 coordinates, ambiguous both-0 when both) and metal-bound CYS thiolate (0 H, expected -1 charge), two hydrogens per water, and valence rules for ligands. Optional protonation=<selector>:<state>[;<selector>:<state>...] overrides titratable residues (HIS HID/HIE/HIP; ASP, GLU protonated/deprotonated (ASH/GLH aliases); CYS thiol/thiolate (CYM); LYS protonated/neutral (LYN)). Overrides strip prior H on those residues, recompute H and write formal charges (mmCIF pdbx_formal_charge; PDB columns 79-80 text). Returns a structured protonationReport on the command outcome. Optional n_terminus=<auto|force-terminal|non-terminal> (default auto) controls N-terminal backbone N assignment: auto preserves legacy isTrueNTerminus placements and emits a warning plus nTerminusReport entry when a terminal assignment is ambiguous (first residue present in chain but label_seq_id/resSeq is not 1; sequence position 1 via mmCIF label_seq_id is treated as an unambiguous true N-terminus); force-terminal forces terminal amines at local peptide-free boundaries (warning when overriding chain-break protection); non-terminal forces amide N (1 H named H, PRO 0 H). n_terminus and protonation options may be combined in any order. This is a heuristic model, not a pKa solver or external titration guarantee.',
    handler: hAddHandler,
  },
  {
    name: 'set',
    usage: 'set <stick_radius|orthoscopic|bg_rgb>, <value> | set <cartoon_color|stick_color|sphere_color|surface_color|line_color|ribbon_color|label_color|dot_color|mesh_color>, <color|-1>[, <selection>]',
    summary:
      'Set a whitelisted global PyMOL setting (stick_radius 0.02–3 Å, orthoscopic on/off, bg_rgb [r, g, b] in 0..1) or an atom-level <rep>_color override, which makes that representation ignore the atom color on the selected atoms (-1 follows atom colors).',
    compatibility: 'approximate',
    phase: 'p1',
    handler: setHandler,
  },
  {
    name: 'unset',
    usage: 'unset <stick_radius|orthoscopic|bg_rgb> | unset <cartoon_color|stick_color|sphere_color|surface_color|line_color|ribbon_color|label_color|dot_color|mesh_color>[, <selection>]',
    summary:
      'Reset one whitelisted setting to its default (stick_radius 0.25, orthoscopic off, bg_rgb [1, 1, 1]) or drop a <rep>_color override so the representation follows atom colors again.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: unsetHandler,
  },
  {
    name: 'clip',
    usage: 'clip off | clip near|far, <distance> | clip slab|planes, <near>, <far>',
    summary: 'Set clipping planes (near/far independent activation, slab near<=far, planes allows near>far) in Å around the camera target.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: clipHandler,
  },
  {
    name: 'orient',
    usage: 'orient [selection]',
    summary: 'Orient the camera on a selection: its principal axes line up with the screen axes and it is framed (default all).',
    compatibility: 'approximate',
    phase: 'p1',
    details:
      'PyMOL `orient [selection [, state [, animate]]]`: only the selection argument is accepted, state/animate are rejected. The rotation comes from Mol* principal-axis math and the framing from the Mol* camera, so the resulting camera matrix is not compared against PyMOL.',
    handler: orientHandler,
  },
  {
    name: 'turn',
    usage: 'turn <x|y|z>, <degrees>',
    summary: 'Rotate the camera around a screen axis (x = right, y = up, z = out of the screen), keeping the target and the camera distance.',
    compatibility: 'approximate',
    phase: 'p1',
    details:
      'Right-handed about the axis as it points at the viewer, so `turn z, 90` rolls the view a quarter turn counter-clockwise. A 0° turn is a no-op. Mol* camera implementation, not compared against PyMOL camera matrices.',
    handler: turnHandler,
  },
  {
    name: 'move',
    usage: 'move <x>, <y>, <z>',
    summary: 'Translate the camera in its own frame in Å (+x right, +y up, +z along the view direction); PyMOL’s `move <x|y|z>, <distance>` shorthand is accepted too.',
    compatibility: 'approximate',
    phase: 'p1',
    details:
      'The target moves with the eye, so the view pans without changing the camera distance. A zero offset is a no-op. Mol* camera implementation, not compared against PyMOL camera matrices.',
    handler: moveHandler,
  },
  {
    name: 'scene',
    usage: 'scene store|recall|rename|delete|list[, names]',
    summary: 'Store, recall, rename, delete or list named scenes (camera, clipping, lighting, stick radius, object visibility/representations/colors/labels).',
    compatibility: 'approximate',
    phase: 'p1',
    handler: sceneHandler,
  },
  {
    name: 'superpose',
    usage: 'superpose <mobile>, <reference>[, fit=backbone|ca]',
    summary: 'Rigid-fit mobile onto reference by polymer sequence matching (Horn quaternion least squares). MolStudio extension; not PyMOL super/cealign equivalence. Explicit atom pairs use the panel or API.',
    compatibility: 'extension',
    phase: 'extension',
    handler: superposeHandler,
  },
  {
    name: 'align',
    usage: 'align <mobile>, <target>[, cycles=5][, cutoff=2.0][, fit=backbone|ca]',
    summary: 'Sequence alignment (BLOSUM62) followed by iterative Horn-Kabsch rigid fit with outlier rejection.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: alignHandler,
  },
  {
    name: 'remove',
    usage: 'remove <selection>',
    summary: 'Delete selected atoms from their owning objects (e.g. remove solvent, remove hetatm).',
    compatibility: 'approximate',
    phase: 'p1',
    handler: removeHandler,
  },
  {
    name: 'create',
    usage: 'create <name>, <selection>',
    summary: 'Copy selected atoms into a new structure object.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: createHandler,
  },
  {
    name: 'extract',
    usage: 'extract <name>, <selection>',
    summary: 'Move selected atoms into a new structure object and remove them from their source objects.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: extractHandler,
  },
  {
    name: 'save',
    usage: 'save <filename.pdb|filename.cif>[, <selection>]',
    summary: 'Download selected atoms (default all) as a PDB (with CONECT) or mmCIF (.cif/.mmcif) file in their current coordinate frame.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: saveHandler,
  },
  {
    name: 'get_area',
    usage: 'get_area [selection][, solvent|molecular]',
    summary: 'Compute Shrake–Rupley surface area in Å² (default solvent-accessible, 1.4 Å probe) with polar/apolar breakdown.',
    compatibility: 'approximate',
    phase: 'p1',
    handler: getAreaHandler,
  },
  {
    name: 'clashes',
    usage: 'clashes [selection][, cutoff=2.2]',
    summary: 'Detect non-bonded heavy-atom steric clashes within cutoff Å (excluding 1–2 and 1–3 bonded pairs).',
    compatibility: 'extension',
    phase: 'extension',
    handler: clashesHandler,
  },
  tmolCommandSpec,
  // P1 commands that stay explicitly unsupported in this build.
  ...(
    [
      ['view', 'view <alignment|store|recall|reset>[, args]'],
    ] as [string, string][]
  ).map(
    ([name, usage]): CommandSpec => ({
      name,
      usage,
      summary: 'P1 command — not implemented in this build.',
      compatibility: 'unsupported',
      phase: 'p1',
      handler: unsupportedHandler(name),
    }),
  ),
];

export const COMMAND_REGISTRY: Map<string, CommandSpec> = new Map(
  COMMAND_SPECS.map((spec) => [spec.name, spec]),
);

export function getCommandSpec(name: string): CommandSpec | undefined {
  return COMMAND_REGISTRY.get(name.toLowerCase());
}

export type { CommandContext };
