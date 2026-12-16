import {
  addKeys,
  cloneSelection,
  selectionSize,
  type AtomRecord,
  type AtomSelection,
} from '../../domain/atoms';
import {
  addResult,
  makeOverlay,
  makeResult,
  nextId,
  type DomainObject,
  type MeasurementAtomRef,
} from '../../domain/state';
import type { MeasurementKind, ResultColumn } from '../../domain/types';
import { computeMeasurement, formatMeasurementValue } from '../../tools/geometry';
import { analyzeInteractions } from '../../tools/interactions';
import { analyzePocket } from '../../tools/pocket';
import type { CommandContext, CommandHandler, CommandRunResult } from '../context';
import { argText, formatAtomRef, parseFiniteNumber } from '../helpers';

interface FlatAtom {
  objectId: string;
  obj: DomainObject;
  atom: AtomRecord;
}

function flattenSelection(ctx: CommandContext, sel: AtomSelection): FlatAtom[] {
  const out: FlatAtom[] = [];
  for (const obj of ctx.state.objects) {
    const keys = sel.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) out.push({ objectId: obj.id, obj, atom });
    }
  }
  return out;
}

function requireAtoms(
  ctx: CommandContext,
  expr: string,
  command: string,
  label = 'selection',
): FlatAtom[] {
  const sel = ctx.resolveSelection(expr);
  const atoms = flattenSelection(ctx, sel);
  if (atoms.length === 0) {
    throw new Error(`${command}: ${label} '${expr}' matched no atoms.`);
  }
  return atoms;
}

function requireSingleAtom(
  ctx: CommandContext,
  expr: string,
  command: string,
  ordinal: string,
): FlatAtom {
  const atoms = requireAtoms(ctx, expr, command);
  if (atoms.length !== 1) {
    throw new Error(
      `${command}: ${ordinal} selection '${expr}' matched ${atoms.length} atoms; expected exactly one atom.`,
    );
  }
  return atoms[0];
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function atomRef(a: FlatAtom): MeasurementAtomRef {
  return {
    objectId: a.objectId,
    key: a.atom.key,
    chain: a.atom.chain,
    resi: a.atom.resi,
    resn: a.atom.resn,
    name: a.atom.name,
  };
}

function distanceBetweenAtoms(a: FlatAtom, b: FlatAtom): number {
  const dx = a.atom.x - b.atom.x;
  const dy = a.atom.y - b.atom.y;
  const dz = a.atom.z - b.atom.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function validateMeasurementName(raw: string, command: string): string {
  const name = raw.trim();
  if (!name) throw new Error(`${command}: measurement name must not be empty.`);
  if (/^[,()[\]]+$/.test(name)) throw new Error(`${command}: invalid measurement name '${raw}'.`);
  return name;
}

interface MeasurementJob {
  kind: MeasurementKind;
  command: string;
  autoNamePrefix: string;
  name?: string;
  selections: string[];
  usage: string;
}

function runMeasurement(ctx: CommandContext, job: MeasurementJob): CommandRunResult {
  const state = ctx.state;
  const expectedArgCount = job.kind === 'distance' ? 2 : job.kind === 'angle' ? 3 : 4;
  if (job.selections.length !== expectedArgCount) throw new Error(`Usage: ${job.usage}`);
  const warnings: string[] = [];
  let chosen: FlatAtom[];
  if (job.kind === 'distance') {
    const left = requireAtoms(ctx, job.selections[0], job.command, 'first selection');
    const right = requireAtoms(ctx, job.selections[1], job.command, 'second selection');
    if (left.length === 1 && right.length === 1) {
      chosen = [left[0], right[0]];
    } else {
      let best: [FlatAtom, FlatAtom] | null = null;
      let bestDist = Infinity;
      for (const a of left) {
        for (const b of right) {
          if (a.objectId === b.objectId && a.atom.key === b.atom.key) continue;
          const d = distanceBetweenAtoms(a, b);
          if (d < bestDist) {
            bestDist = d;
            best = [a, b];
          }
        }
      }
      if (!best) {
        throw new Error(
          `${job.command}: the two selections contain only the same atom; nothing to measure.`,
        );
      }
      chosen = best;
      if (left.length * right.length > 1) {
        warnings.push(
          `Measured the closest pair between ${left.length} and ${right.length} atoms.`,
        );
      }
    }
  } else {
    chosen = job.selections.map((expr, idx) =>
      requireSingleAtom(ctx, expr, job.command, `atom ${idx + 1}`),
    );
  }
  const points = chosen.map((c) => ({ x: c.atom.x, y: c.atom.y, z: c.atom.z }));
  const { value, unit } = computeMeasurement(job.kind, points);
  const rounded = round(value, 2);
  const seq = (state.counters.measurement ?? 0) + 1;
  const name = job.name ?? `${job.autoNamePrefix} ${seq}`;
  const overlayId = nextId(state, 'overlay');
  const measurementId = nextId(state, 'measurement');
  const displayValue = formatMeasurementValue(job.kind, rounded);
  const label = `${job.kind === 'distance' ? 'Distance' : job.kind === 'angle' ? 'Angle' : 'Dihedral'} ${name}`;
  const members: AtomSelection = new Map();
  for (const c of chosen) addKeys(members, c.objectId, [c.atom.key]);
  state.overlays.push({
    id: overlayId,
    label: `${label}: ${displayValue}`,
    kind: 'measurement',
    visible: true,
    members: cloneSelection(members),
    color: '#fbbf24',
  });
  const columns: ResultColumn[] = [
    { key: 'measurement', label: 'Measurement' },
    { key: 'value', label: `Value (${unit})`, align: 'right' },
    { key: 'atoms', label: 'Atoms' },
  ];
  const atomsText = chosen.map((c) => formatAtomRef(c.atom)).join(' — ');
  const result = makeResult(state, {
    tool: job.kind,
    title: label,
    subtitle: `${displayValue} · ${chosen.map((c) => c.atom.resn + ' ' + c.atom.chain + ':' + c.atom.resi).join(' · ')}`,
    columns,
    rows: [
      {
        values: { measurement: name, value: rounded, atoms: atomsText },
        members: cloneSelection(members),
      },
    ],
    warnings,
    parameters: {
      kind: job.kind,
      atomCount: chosen.length,
    },
    units: [unit],
    algorithm: 'geometry-coordinates',
    algorithmVersion: '1.0.0',
    overlayId,
    idPrefix: 'res',
  });
  state.overlays[state.overlays.length - 1].resultId = result.id;
  addResult(state, result);
  state.measurements.push({
    id: measurementId,
    name,
    kind: job.kind,
    atoms: chosen.map(atomRef),
    value: rounded,
    unit,
    overlayId,
    resultId: result.id,
  });
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `${label}: ${displayValue} (${atomsText}).`,
    warnings: warnings.length ? warnings : undefined,
  };
}

function parseMeasurementArgs(
  command: string,
  args: string[],
  usage: string,
  fixedSelections: number,
): { name?: string; selections: string[] } {
  if (args.length === fixedSelections) {
    return { selections: args.map((a) => argText(a)) };
  }
  if (args.length === fixedSelections + 1) {
    const name = validateMeasurementName(argText(args[0]), command);
    return { name, selections: args.slice(1).map((a) => argText(a)) };
  }
  throw new Error(`Usage: ${usage}`);
}

export const distanceHandler: CommandHandler = (ctx, args) => {
  const parsed = parseMeasurementArgs('distance', args, 'distance [name,] <selection1>, <selection2>', 2);
  return runMeasurement(ctx, {
    kind: 'distance',
    command: 'distance',
    autoNamePrefix: 'distance',
    name: parsed.name,
    selections: parsed.selections,
    usage: 'distance [name,] <selection1>, <selection2>',
  });
};

export const angleHandler: CommandHandler = (ctx, args) => {
  const parsed = parseMeasurementArgs('angle', args, 'angle [name,] <selection1>, <selection2>, <selection3>', 3);
  return runMeasurement(ctx, {
    kind: 'angle',
    command: 'angle',
    autoNamePrefix: 'angle',
    name: parsed.name,
    selections: parsed.selections,
    usage: 'angle [name,] <selection1>, <selection2>, <selection3>',
  });
};

export const dihedralHandler: CommandHandler = (ctx, args) => {
  const parsed = parseMeasurementArgs(
    'dihedral',
    args,
    'dihedral [name,] <selection1>, <selection2>, <selection3>, <selection4>',
    4,
  );
  return runMeasurement(ctx, {
    kind: 'dihedral',
    command: 'dihedral',
    autoNamePrefix: 'dihedral',
    name: parsed.name,
    selections: parsed.selections,
    usage: 'dihedral [name,] <selection1>, <selection2>, <selection3>, <selection4>',
  });
};

interface PocketArgs {
  selectionExpr?: string;
  cutoff: number;
}

function resolvePocketArgs(args: string[], command: string, usage: string): PocketArgs {
  if (args.length === 0) return { cutoff: 5 };
  if (args.length === 1) {
    const only = argText(args[0]);
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(only)) {
      return { cutoff: parseFiniteNumber(args[0], `${command} cutoff`), selectionExpr: undefined };
    }
    return { selectionExpr: only, cutoff: 5 };
  }
  if (args.length === 2) {
    const expr = argText(args[0]);
    if (!expr) throw new Error(`Usage: ${usage}`);
    return { selectionExpr: expr, cutoff: parseFiniteNumber(args[1], `${command} cutoff`) };
  }
  throw new Error(`Usage: ${usage}`);
}

function currentSelectionOrError(ctx: CommandContext, command: string, hint: string): AtomSelection {
  const current = ctx.resolveSelection('all');
  void current;
  const sel = ctx.state.currentSelection;
  if (selectionSize(sel) === 0) {
    throw new Error(`${command}: no selection. ${hint}`);
  }
  // Prune to live atoms.
  const pruned: AtomSelection = new Map();
  for (const obj of ctx.state.objects) {
    const keys = sel.get(obj.id);
    if (!keys) continue;
    const keep = new Set<string>();
    for (const k of keys) if (obj.byKey.has(k)) keep.add(k);
    if (keep.size) pruned.set(obj.id, keep);
  }
  if (selectionSize(pruned) === 0) throw new Error(`${command}: no selection. ${hint}`);
  return pruned;
}

export const pocketHandler: CommandHandler = (ctx, args) => {
  const state = ctx.state;
  const usage = 'pocket [selection[, cutoff]]';
  const parsed = resolvePocketArgs(args, 'pocket', usage);
  const reference = parsed.selectionExpr
    ? ctx.resolveSelection(parsed.selectionExpr)
    : currentSelectionOrError(
        ctx,
        'Pocket',
        'Select a ligand or pass a selection (pocket <selection>, [cutoff]).',
      );
  if (selectionSize(reference) === 0) {
    throw new Error(
      `Pocket: selection '${parsed.selectionExpr ?? ''}' matched no atoms (${reference.size} objects).`,
    );
  }
  const cutoff = parsed.cutoff;
  const analysis = analyzePocket(state.objects, reference, {
    cutoff,
    heavyOnly: true,
    byres: true,
  });
  const refObjectIds = [...reference.keys()];
  const columns: ResultColumn[] = [
    { key: 'residue', label: 'Residue' },
    { key: 'chain', label: 'Chain' },
    { key: 'distance', label: `Min distance (Å)`, align: 'right' },
    { key: 'atoms', label: 'Atoms', align: 'right' },
    { key: 'object', label: 'Object' },
  ];
  const rows = analysis.rows.map((row) => {
    const members: AtomSelection = new Map([[row.objectId, new Set(row.members)]]);
    return {
      values: {
        residue: `${row.resn} ${row.resi}`,
        chain: row.chain,
        distance: round(row.minDistance, 2),
        atoms: row.members.length,
        object: row.objectName,
      },
      members,
    };
  });
  const overlay = makeOverlay(state, {
    label: `Binding pocket (${cutoff} Å)`,
    kind: 'pocket',
    members: cloneSelection(analysis.pocket),
    color: '#22d3ee',
  });
  const result = makeResult(state, {
    tool: 'pocket',
    title: 'Binding pocket',
    subtitle: `${selectionSize(reference)} reference atoms within ${cutoff} Å (heavy atoms, byres)`,
    columns,
    rows,
    warnings: analysis.warnings,
    parameters: {
      cutoff,
      heavyOnly: true,
      byres: true,
      referenceAtoms: selectionSize(reference),
    },
    units: ['Å'],
    algorithm: 'pocket-contact',
    algorithmVersion: '1.0.0',
    overlayId: overlay.id,
    inputObjectIds: refObjectIds,
  });
  overlay.resultId = result.id;
  addResult(state, result);
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Binding pocket: ${rows.length} residue${rows.length === 1 ? '' : 's'}, ${selectionSize(analysis.pocket)} atoms within ${cutoff} Å.`,
    warnings: analysis.warnings.length ? analysis.warnings : undefined,
  };
};

export const interactionsHandler: CommandHandler = (ctx, args) => {
  const state = ctx.state;
  const usage = 'interactions [selection[, cutoff]]';
  const parsed = resolvePocketArgs(args, 'interactions', usage);
  const ligand = parsed.selectionExpr
    ? ctx.resolveSelection(parsed.selectionExpr)
    : currentSelectionOrError(
        ctx,
        'Interactions',
        'Select a ligand or pass a selection (interactions <selection>, [cutoff]).',
      );
  if (selectionSize(ligand) === 0) {
    throw new Error(
      `Interactions: selection '${parsed.selectionExpr ?? ''}' matched no atoms.`,
    );
  }
  const cutoff = parsed.cutoff;
  const analysis = analyzeInteractions(state.objects, ligand, { cutoff });
  const ligandObjectIds = [...ligand.keys()];
  const columns: ResultColumn[] = [
    { key: 'interaction', label: 'Interaction' },
    { key: 'ligandAtom', label: 'Ligand atom' },
    { key: 'residue', label: 'Residue' },
    { key: 'chain', label: 'Chain' },
    { key: 'proteinAtom', label: 'Protein atom' },
    { key: 'distance', label: `Distance (Å)`, align: 'right' },
  ];
  const rows = analysis.rows.map((row) => ({
    values: { ...row.values },
    members: cloneSelection(row.members),
  }));
  const overlay = makeOverlay(state, {
    label: `Interactions (≤ ${analysis.cutoff} Å)`,
    kind: 'interactions',
    members: cloneSelection(analysis.overlay),
    color: '#f472b6',
  });
  const countsText = Object.entries(analysis.counts)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');
  const result = makeResult(state, {
    tool: 'interactions',
    title: 'Ligand interactions',
    subtitle: `${analysis.rows.length} contact${analysis.rows.length === 1 ? '' : 's'} ≤ ${analysis.cutoff} Å${countsText ? ` (${countsText})` : ''}`,
    columns,
    rows,
    warnings: analysis.warnings,
    parameters: {
      cutoff: analysis.cutoff,
      saltBridge: 4.0,
      hbond: 3.5,
      hydrophobic: 4.0,
    },
    units: ['Å'],
    algorithm: 'contacts-heuristic',
    algorithmVersion: '1.0.0',
    overlayId: overlay.id,
    inputObjectIds: ligandObjectIds,
  });
  overlay.resultId = result.id;
  addResult(state, result);
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Interactions: ${rows.length} contact${rows.length === 1 ? '' : 's'} within ${analysis.cutoff} Å${countsText ? ` (${countsText})` : ''}.`,
    warnings: analysis.warnings.length ? analysis.warnings : undefined,
  };
};
