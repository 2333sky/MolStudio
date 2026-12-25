/**
 * High-frequency PyMOL structure/analysis commands:
 * `remove`, `create`, `extract`, `save`, `get_area`, `clashes`, and `align`.
 */
import { downloadBlob } from '../../app/fileIo';
import {
  addKeys,
  selectionSize,
  type AtomRecord,
  type AtomSelection,
} from '../../domain/atoms';
import { hashText } from '../../domain/hash';
import { buildSpatialGrid } from '../../domain/spatialGrid';
import {
  addResult,
  ensureMask,
  findObject,
  makeObjectId,
  makeOverlay,
  makeResult,
  markStructureChanged,
  removeObject,
  type DomainObject,
  type DomainState,
} from '../../domain/state';
import {
  applyTransformToAtoms,
  composeTransforms,
  identityTransform,
  invertTransform,
} from '../../domain/rigid';
import {
  fitPairsFromDomainIterative,
  matchSequencePairs,
  matrixToArray,
  type SuperposeMetadata,
} from '../../domain/superpose';
import { superposeRewriteError } from '../../tools/superposeRun';
import { shrakeRupleyAreas, vdwRadiusOf } from '../../tools/colorThemes';
import { createSelectionEvalContext, evaluateSelectionText } from '../../selection/evaluate';
import type { CommandHandler, CommandRunResult } from '../context';
import { argText } from '../helpers';
import { applyDefaultCartoon } from './system';

function formatPdbCoord(v: number): string {
  const s = v.toFixed(3);
  return s.length > 8 ? s.slice(0, 8) : s.padStart(8);
}

/** Serialize an ordered list of AtomRecords into a valid PDB coordinate file. */
export function serializeAtomsToPdb(atoms: ReadonlyArray<AtomRecord>): string {
  const lines: string[] = [];
  let serial = 0;
  for (const atom of atoms) {
    serial++;
    const serialStr = String(serial > 99999 ? serial % 100000 : serial).padStart(5);
    const record = atom.isPolymer ? 'ATOM  ' : 'HETATM';
    const rawName = atom.name.trim();
    const name = rawName.length >= 4 ? rawName.slice(0, 4) : ` ${rawName.padEnd(3)}`;
    const alt = (atom.altloc || ' ').slice(0, 1);
    const resn = atom.resn.trim().slice(0, 3).padStart(3);
    const chain = (atom.chain || ' ').slice(0, 1);
    const resSeq = String(atom.resSeq).padStart(4).slice(-4);
    const ins = (atom.insCode || ' ').slice(0, 1);
    const occ = (Number.isFinite(atom.occupancy) ? atom.occupancy : 1).toFixed(2).padStart(6).slice(-6);
    const bfac = (Number.isFinite(atom.bfactor) ? atom.bfactor : 0).toFixed(2).padStart(6).slice(-6);
    const segi = (atom.segi || '').slice(0, 4).padEnd(4);
    const elem = atom.elem.trim().slice(0, 2).padStart(2);
    lines.push(
      `${record}${serialStr} ${name}${alt}${resn} ${chain}${resSeq}${ins}   ` +
        `${formatPdbCoord(atom.x)}${formatPdbCoord(atom.y)}${formatPdbCoord(atom.z)}` +
        `${occ}${bfac}      ${segi}${elem}`,
    );
  }
  lines.push('END');
  return `${lines.join('\n')}\n`;
}

function preserveObjectAnnotations(state: DomainState, obj: DomainObject): void {
  const valid = obj.byKey;
  const masks = state.masks.get(obj.id);
  if (masks) {
    for (const set of Object.values(masks)) {
      for (const key of [...set]) if (!valid.has(key)) set.delete(key);
    }
  }
  const colors = state.colors.get(obj.id);
  if (colors) {
    for (const key of [...colors.keys()]) if (!valid.has(key)) colors.delete(key);
  }
  const repColors = state.repColors.get(obj.id);
  if (repColors) {
    for (const map of Object.values(repColors)) {
      if (!map) continue;
      for (const key of [...map.keys()]) if (!valid.has(key)) map.delete(key);
    }
  }
  const labels = state.labels.get(obj.id);
  if (labels) {
    for (const key of [...labels.keys()]) if (!valid.has(key)) labels.delete(key);
  }
  const selKeys = state.currentSelection.get(obj.id);
  if (selKeys) {
    for (const key of [...selKeys]) if (!valid.has(key)) selKeys.delete(key);
    if (selKeys.size === 0) state.currentSelection.delete(obj.id);
  }
  for (const named of state.selections) {
    const keys = named.members.get(obj.id);
    if (!keys) continue;
    for (const key of [...keys]) if (!valid.has(key)) keys.delete(key);
    if (keys.size === 0) named.members.delete(obj.id);
  }
}

async function removeAtomsFromState(
  ctx: Parameters<CommandHandler>[0],
  selection: AtomSelection,
): Promise<{ removedAtoms: number; removedObjects: string[]; updatedObjects: string[] }> {
  const state = ctx.state;
  let removedAtoms = 0;
  const removedObjects: string[] = [];
  const updatedObjects: string[] = [];

  for (let i = state.objects.length - 1; i >= 0; i--) {
    const obj = state.objects[i]!;
    const dropKeys = selection.get(obj.id);
    if (!dropKeys || dropKeys.size === 0) continue;
    const remaining = obj.atoms.filter((a) => !dropKeys.has(a.key));
    const droppedHere = obj.atoms.length - remaining.length;
    if (droppedHere === 0) continue;
    removedAtoms += droppedHere;
    if (remaining.length === 0) {
      removeObject(state, obj.id);
      removedObjects.push(obj.name);
      continue;
    }
    const pdbText = serializeAtomsToPdb(remaining);
    const parsed = await ctx.parseStructure({
      objectId: obj.id,
      name: obj.name,
      format: 'pdb',
      sourceText: pdbText,
      sourceHash: hashText(pdbText),
      revision: obj.revision + 1,
    });
    state.objects[i] = {
      ...parsed.object,
      sourceUrl: obj.sourceUrl,
      // Coordinates are already baked into the rewritten PDB text.
      superpose: undefined,
    };
    preserveObjectAnnotations(state, state.objects[i]!);
    markStructureChanged(state, obj.id);
    updatedObjects.push(obj.name);
  }
  return { removedAtoms, removedObjects, updatedObjects };
}

/** `remove <selection>` — delete selected atoms from their owning objects. */
export const removeHandler: CommandHandler = async (ctx, args): Promise<CommandRunResult> => {
  if (args.length !== 1) throw new Error('Usage: remove <selection>');
  const expr = argText(args[0]).trim();
  if (!expr) throw new Error('Usage: remove <selection>');
  const selection = evaluateSelectionText(expr, createSelectionEvalContext(ctx.state));
  if (selectionSize(selection) === 0) {
    return { status: 'ok', message: `remove: 0 atoms matched '${expr}'.` };
  }
  const { removedAtoms, removedObjects, updatedObjects } = await removeAtomsFromState(ctx, selection);
  if (removedAtoms === 0) {
    return { status: 'ok', message: `remove: 0 atoms matched '${expr}'.` };
  }
  ctx.markChanged();
  const details: string[] = [];
  if (updatedObjects.length) details.push(`updated ${updatedObjects.join(', ')}`);
  if (removedObjects.length) details.push(`removed empty object(s) ${removedObjects.join(', ')}`);
  return {
    status: 'ok',
    message: `Removed ${removedAtoms} atom${removedAtoms === 1 ? '' : 's'} (${details.join('; ')}).`,
  };
};

async function createObjectFromSelection(
  ctx: Parameters<CommandHandler>[0],
  rawName: string,
  expr: string,
  extractFromSource: boolean,
): Promise<CommandRunResult> {
  const name = rawName.trim();
  if (!name) throw new Error(`Usage: ${extractFromSource ? 'extract' : 'create'} <name>, <selection>`);
  const selection = evaluateSelectionText(expr, createSelectionEvalContext(ctx.state));
  const picked: AtomRecord[] = [];
  for (const obj of ctx.state.objects) {
    const keys = selection.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) picked.push(atom);
    }
  }
  if (picked.length === 0) {
    throw new Error(`${extractFromSource ? 'extract' : 'create'}: selection '${expr}' matched 0 atoms.`);
  }
  const pdbText = serializeAtomsToPdb(picked);
  const existing = new Set(ctx.state.objects.map((o) => o.id));
  const objectId = makeObjectId(name, existing);
  const parsed = await ctx.parseStructure({
    objectId,
    name,
    format: 'pdb',
    sourceText: pdbText,
    sourceHash: hashText(pdbText),
  });
  ctx.state.objects.push(parsed.object);
  ctx.state.objectVisible.set(parsed.object.id, true);
  const addedCartoon = applyDefaultCartoon(ctx.state, parsed.object);
  if (addedCartoon === 0) {
    const mask = ensureMask(ctx.state, parsed.object.id);
    for (const atom of parsed.object.atoms) mask.sticks.add(atom.key);
  }
  if (extractFromSource) {
    await removeAtomsFromState(ctx, selection);
  }
  ctx.markChanged();
  return {
    status: 'ok',
    message: `${extractFromSource ? 'Extracted' : 'Created'} object '${parsed.object.name}' (${parsed.object.atoms.length} atoms, ${parsed.object.residueCount} residues).`,
  };
}

/** `create <name>, <selection>` — copy selected atoms into a new object. */
export const createHandler: CommandHandler = async (ctx, args) => {
  if (args.length !== 2) throw new Error('Usage: create <name>, <selection>');
  return createObjectFromSelection(ctx, argText(args[0]), argText(args[1]), false);
};

/** `extract <name>, <selection>` — move selected atoms into a new object. */
export const extractHandler: CommandHandler = async (ctx, args) => {
  if (args.length !== 2) throw new Error('Usage: extract <name>, <selection>');
  return createObjectFromSelection(ctx, argText(args[0]), argText(args[1]), true);
};

/** `save <filename>[, <selection>]` — download selected atoms as a PDB file. */
export const saveHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length < 1 || args.length > 2) throw new Error('Usage: save <filename.pdb>[, <selection>]');
  let filename = argText(args[0]).trim();
  if (!filename) throw new Error('Usage: save <filename.pdb>[, <selection>]');
  if (!/\.(pdb|ent)$/i.test(filename)) filename = `${filename}.pdb`;
  const expr = args.length === 2 ? argText(args[1]).trim() : 'all';
  const selection = evaluateSelectionText(expr || 'all', createSelectionEvalContext(ctx.state));
  const picked: AtomRecord[] = [];
  for (const obj of ctx.state.objects) {
    const keys = selection.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) {
      if (keys.has(atom.key)) picked.push(atom);
    }
  }
  if (picked.length === 0) {
    throw new Error(`save: selection '${expr || 'all'}' matched 0 atoms.`);
  }
  const pdbText = serializeAtomsToPdb(picked);
  if (typeof Blob !== 'undefined' && typeof document !== 'undefined') {
    downloadBlob(filename, new Blob([pdbText], { type: 'chemical/x-pdb;charset=utf-8' }));
  }
  return {
    status: 'ok',
    message: `Saved ${picked.length} atoms to ${filename} (PDB, current coordinates).`,
  };
};

/** `get_area [<selection>][, solvent|molecular]` — Shrake–Rupley SASA in Å². */
export const getAreaHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length > 2) throw new Error('Usage: get_area [selection][, solvent|molecular]');
  const expr = args.length >= 1 && argText(args[0]).trim() ? argText(args[0]).trim() : 'all';
  let mode: 'solvent' | 'molecular' = 'solvent';
  if (args.length === 2) {
    const raw = argText(args[1]).trim().toLowerCase();
    if (raw === 'molecular' || raw === 'vdw' || raw === '0') mode = 'molecular';
    else if (raw === 'solvent' || raw === 'sasa' || raw === '1') mode = 'solvent';
    else throw new Error(`get_area: expected 'solvent' or 'molecular' (got '${argText(args[1])}').`);
  }
  const selection = evaluateSelectionText(expr, createSelectionEvalContext(ctx.state));
  const totalAtoms = selectionSize(selection);
  if (totalAtoms === 0) throw new Error(`get_area: selection '${expr}' matched 0 atoms.`);
  const probe = mode === 'solvent' ? 1.4 : 0;
  let totalArea = 0;
  let polarArea = 0;
  let apolarArea = 0;
  for (const obj of ctx.state.objects) {
    const keys = selection.get(obj.id);
    if (!keys || keys.size === 0) continue;
    // Compute occlusion against the full owning object so buried atoms report 0 Å².
    const areas = shrakeRupleyAreas(obj.atoms, probe);
    for (const atom of obj.atoms) {
      if (!keys.has(atom.key)) continue;
      const a = areas.get(atom.key) ?? 0;
      totalArea += a;
      const e = atom.elem.toUpperCase();
      if (e === 'N' || e === 'O' || e === 'S' || e === 'P') polarArea += a;
      else apolarArea += a;
    }
  }
  const label = mode === 'solvent' ? 'SASA (probe 1.4 Å)' : 'Molecular surface area (probe 0 Å)';
  return {
    status: 'ok',
    message: `${label} of '${expr}' (${totalAtoms} atoms): ${totalArea.toFixed(2)} Å² (polar ${polarArea.toFixed(2)} Å², apolar ${apolarArea.toFixed(2)} Å²).`,
  };
};

/** `clashes [<selection>][, cutoff=2.2]` — detect non-bonded heavy-atom steric clashes. */
export const clashesHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length > 2) throw new Error('Usage: clashes [selection][, cutoff]');
  const expr = args.length >= 1 && argText(args[0]).trim() ? argText(args[0]).trim() : 'all';
  let cutoff = 2.2;
  if (args.length === 2) {
    const raw = argText(args[1]).trim().replace(/^cutoff\s*=\s*/i, '');
    const parsed = Number.parseFloat(raw);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 6) {
      throw new Error(`clashes: cutoff must be a number in (0, 6] Å (got '${argText(args[1])}').`);
    }
    cutoff = parsed;
  }
  const selection = evaluateSelectionText(expr, createSelectionEvalContext(ctx.state));
  if (selectionSize(selection) === 0) {
    throw new Error(`clashes: selection '${expr}' matched 0 atoms.`);
  }
  const rows: {
    values: Record<string, string | number>;
    members: AtomSelection;
    distance: number;
    overlap: number;
    from: { objectId: string; key: string };
    to: { objectId: string; key: string };
  }[] = [];
  const overlaySelection: AtomSelection = new Map();

  for (const obj of ctx.state.objects) {
    const selKeys = selection.get(obj.id);
    if (!selKeys || selKeys.size === 0) continue;
    const heavy = obj.atoms.filter((a) => !a.isHydrogen);
    if (heavy.length < 2) continue;
    const adj = new Map<string, Set<string>>();
    for (const b of obj.bonds) {
      if (!adj.has(b.a)) adj.set(b.a, new Set());
      if (!adj.has(b.b)) adj.set(b.b, new Set());
      adj.get(b.a)!.add(b.b);
      adj.get(b.b)!.add(b.a);
    }
    const is12Or13 = (k1: string, k2: string): boolean => {
      const n1 = adj.get(k1);
      if (!n1) return false;
      if (n1.has(k2)) return true;
      for (const mid of n1) {
        if (adj.get(mid)?.has(k2)) return true;
      }
      return false;
    };
    const grid = buildSpatialGrid(heavy, Math.max(cutoff, 3.0));
    const seen = new Set<string>();
    for (let i = 0; i < heavy.length; i++) {
      const a = heavy[i]!;
      if (!selKeys.has(a.key)) continue;
      const res = grid.find(a.x, a.y, a.z, cutoff);
      for (let k = 0; k < res.count; k++) {
        const j = res.indices[k]!;
        if (j === i) continue;
        const b = heavy[j]!;
        if (a.altloc && b.altloc && a.altloc !== b.altloc) continue;
        if (a.chain === b.chain && a.resi === b.resi && a.name === b.name) continue;
        const pairKey = a.key < b.key ? `${a.key}|${b.key}` : `${b.key}|${a.key}`;
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);
        if (is12Or13(a.key, b.key)) continue;
        const d = Math.sqrt(res.squaredDistances[k]!);
        const vdwSum = vdwRadiusOf(a.elem) + vdwRadiusOf(b.elem);
        const overlap = Math.max(0, vdwSum - d);
        const members: AtomSelection = new Map();
        addKeys(members, obj.id, [a.key, b.key]);
        addKeys(overlaySelection, obj.id, [a.key, b.key]);
        rows.push({
          distance: d,
          overlap,
          from: { objectId: obj.id, key: a.key },
          to: { objectId: obj.id, key: b.key },
          members,
          values: {
            atomA: `${a.chain || '-'}:${a.resn}${a.resi}:${a.name}`,
            atomB: `${b.chain || '-'}:${b.resn}${b.resi}:${b.name}`,
            distance: Math.round(d * 100) / 100,
            overlap: Math.round(overlap * 100) / 100,
          },
        });
      }
    }
  }
  rows.sort((a, b) => a.distance - b.distance);
  const top = rows.slice(0, 200);
  const overlay = makeOverlay(ctx.state, {
    kind: 'interactions',
    label: `Clashes (${expr})`,
    members: overlaySelection,
    color: '#ef4444',
    cutoff,
    showLabels: true,
    engine: 'geometric',
  });
  const result = makeResult(ctx.state, {
    tool: 'interactions',
    title: `Clashes ≤ ${cutoff} Å (${expr})`,
    subtitle:
      rows.length === 0
        ? `No non-bonded heavy-atom clashes within ${cutoff} Å.`
        : `${rows.length} non-bonded heavy-atom clash${rows.length === 1 ? '' : 'es'} within ${cutoff} Å (excluding 1–2/1–3 bonded pairs).`,
    parameters: { engine: 'clash-screen', selection: expr, cutoff },
    warnings: rows.length > 200 ? [`Showing 200 closest clashes out of ${rows.length}.`] : [],
    columns: [
      { key: 'atomA', label: 'Atom A' },
      { key: 'atomB', label: 'Atom B' },
      { key: 'distance', label: 'Distance (Å)', align: 'right' },
      { key: 'overlap', label: 'VdW Overlap (Å)', align: 'right' },
    ],
    rows: top.map((r) => ({
      values: r.values,
      members: r.members,
    })),
    overlayId: overlay.id,
  });
  overlay.resultId = result.id;
  addResult(ctx.state, result);
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Clashes (${expr}, ≤ ${cutoff} Å): ${rows.length} clash${rows.length === 1 ? '' : 'es'} found.`,
  };
};

/**
 * `align <mobile>, <target>[, cycles=5][, cutoff=2.0][, fit=backbone|ca]`
 * Sequence alignment (BLOSUM62 Gotoh) followed by iterative Horn-Kabsch outlier rejection.
 */
export const alignHandler: CommandHandler = (ctx, args): CommandRunResult => {
  if (args.length < 2 || args.length > 5) {
    throw new Error('Usage: align <mobile>, <target>[, cycles=5][, cutoff=2.0][, fit=backbone|ca]');
  }
  const mobileName = argText(args[0]).trim();
  const targetName = argText(args[1]).trim();
  const mobile = findObject(ctx.state, mobileName);
  if (!mobile) throw new Error(`align: unknown mobile object '${mobileName}'.`);
  const reference = findObject(ctx.state, targetName);
  if (!reference) throw new Error(`align: unknown target object '${targetName}'.`);
  if (mobile.id === reference.id) throw new Error('align: mobile and target must be different objects.');

  let cycles = 5;
  let cutoff = 2.0;
  let fitAtoms: 'backbone' | 'ca' = 'backbone';
  for (let i = 2; i < args.length; i++) {
    const token = argText(args[i]).trim();
    const lower = token.toLowerCase();
    if (lower.startsWith('cycles=')) {
      cycles = Number.parseInt(token.slice(7), 10);
      if (!Number.isFinite(cycles) || cycles < 0 || cycles > 20) {
        throw new Error(`align: cycles must be an integer in [0, 20] (got '${token}').`);
      }
    } else if (lower.startsWith('cutoff=')) {
      cutoff = Number.parseFloat(token.slice(7));
      if (!Number.isFinite(cutoff) || cutoff <= 0 || cutoff > 10) {
        throw new Error(`align: cutoff must be a positive number ≤ 10 (got '${token}').`);
      }
    } else if (lower.startsWith('fit=')) {
      const v = lower.slice(4);
      if (v !== 'backbone' && v !== 'ca') throw new Error(`align: fit must be backbone or ca (got '${token}').`);
      fitAtoms = v;
    } else if (lower === 'backbone' || lower === 'ca') {
      fitAtoms = lower;
    } else {
      throw new Error(`align: unrecognized option '${token}' (expected cycles=N, cutoff=X, or fit=backbone|ca).`);
    }
  }

  const matched = matchSequencePairs(mobile, reference, fitAtoms);
  const fitted = fitPairsFromDomainIterative(mobile, reference, matched.pairs, cycles, cutoff);
  const prior = mobile.superpose?.transform ?? identityTransform();
  const cumulative = composeTransforms(fitted.fit, prior);
  const rewriteErr = superposeRewriteError(mobile, cumulative);
  if (rewriteErr) throw new Error(`align: ${rewriteErr}`);

  const updatedAtoms = applyTransformToAtoms(mobile.atoms, fitted.fit);
  const byKey = new Map(updatedAtoms.map((a) => [a.key, a]));
  const meta: SuperposeMetadata = {
    transform: cumulative,
    algorithm: 'horn-kabsch+sequence',
    algorithmVersion: '1.0.0',
    method: 'sequence',
    fitAtoms,
    referenceId: reference.id,
    referenceName: reference.name,
    pairCount: fitted.activePairs.length,
    rmsdBefore: fitted.rmsdBefore,
    rmsdAfter: fitted.rmsdAfter,
    alignedResidues: matched.alignedResidues,
    ...(matched.chainPair ? { chainPair: matched.chainPair } : {}),
  };
  const idx = ctx.state.objects.findIndex((o) => o.id === mobile.id);
  ctx.state.objects[idx] = {
    ...mobile,
    atoms: updatedAtoms,
    byKey,
    superpose: meta,
    revision: mobile.revision + 1,
  };
  void invertTransform(cumulative);
  void matrixToArray(fitted.fit.rotation);
  markStructureChanged(ctx.state, mobile.id);

  const result = makeResult(ctx.state, {
    tool: 'superpose',
    title: `Align ${mobile.name} → ${reference.name}`,
    subtitle: `RMSD ${fitted.rmsdAfter.toFixed(3)} Å (${fitted.activePairs.length} atoms after ${cycles} cycle${cycles === 1 ? '' : 's'}, ${fitted.rejectedCount} outliers rejected; initial ${fitted.rmsdBefore.toFixed(3)} Å).`,
    parameters: {
      mobile: mobile.name,
      reference: reference.name,
      fitAtoms,
      cycles,
      cutoff,
      pairCount: fitted.activePairs.length,
      rejectedOutliers: fitted.rejectedCount,
    },
    warnings: [],
    columns: [
      { key: 'metric', label: 'Metric' },
      { key: 'value', label: 'Value', align: 'right' },
    ],
    rows: [
      { values: { metric: 'Final RMSD (Å)', value: Number(fitted.rmsdAfter.toFixed(3)) }, members: new Map() },
      { values: { metric: 'Initial RMSD (Å)', value: Number(fitted.rmsdBefore.toFixed(3)) }, members: new Map() },
      { values: { metric: 'Aligned atoms (kept)', value: fitted.activePairs.length }, members: new Map() },
      { values: { metric: 'Outliers rejected', value: fitted.rejectedCount }, members: new Map() },
    ],
  });
  addResult(ctx.state, result);
  ctx.setActiveResult(result.id);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `Aligned ${mobile.name} onto ${reference.name}: RMSD = ${fitted.rmsdAfter.toFixed(3)} Å (${fitted.activePairs.length} atoms, ${fitted.rejectedCount} rejected over ${cycles} cycles; before ${fitted.rmsdBefore.toFixed(3)} Å).`,
  };
};
