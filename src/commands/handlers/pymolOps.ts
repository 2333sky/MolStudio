/**
 * High-frequency PyMOL structure/analysis commands:
 * `remove`, `create`, `extract`, `save`, `get_area`, `clashes`, and `align`.
 */
import { downloadBlob } from '../../app/fileIo';
import {
  addKeys,
  isCovalentBond,
  selectionSize,
  type AtomBond,
  type AtomRecord,
  type AtomSelection,
} from '../../domain/atoms';
import { hashText } from '../../domain/hash';
import { mergePreservedBonds } from '../../domain/bondMerge';
import { buildSpatialGrid } from '../../domain/spatialGrid';
import {
  addInterObjectCovalentLink,
  addResult,
  ensureMask,
  findObject,
  makeObjectId,
  makeOverlay,
  makeResult,
  markStructureChanged,
  pruneInvalidInterObjectLinks,
  removeObject,
  type DomainObject,
  type DomainState,
  type InterObjectCovalentLink,
} from '../../domain/state';
import {
  applyTransformToAtoms,
  composeTransforms,
  identityTransform,
  invertTransform,
} from '../../domain/rigid';
import {
  fitPairsFromDomainIterative,
  matchMultiChainSequencePairs,
  matrixToArray,
  type SuperposeMetadata,
} from '../../domain/superpose';
import { superposeRewriteError } from '../../tools/superposeRun';
import { shrakeRupleyAreas, vdwRadiusOf } from '../../tools/colorThemes';
import { createSelectionEvalContext, evaluateSelectionText } from '../../selection/evaluate';
import type { CommandHandler, CommandRunResult } from '../context';
import { argText } from '../helpers';
import { applyDefaultCartoon } from './system';

const CHAIN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefghijklmnopqrstuvwxyz';

function formatPdbCoord(v: number): string {
  const s = v.toFixed(3);
  return s.length > 8 ? s.slice(0, 8) : s.padStart(8);
}

const PDB_MAX_ATOM_SERIAL = 99999;
const PDB_MIN_RESSEQ = -999;
const PDB_MAX_RESSEQ = 9999;

function pdbFieldLimitError(message: string): string {
  return `${message} Use mmCIF instead (save <name>.cif).`;
}

/** Project an atom to its exact PDB identity columns (without fixed-column padding). */
function pdbProjectedIdentity(atom: AtomRecord): string {
  const rawName = atom.name.trim();
  const nameField = rawName.length >= 4 ? rawName.slice(0, 4) : ` ${rawName.padEnd(3)}`;
  const altField = (atom.altloc || ' ').slice(0, 1);
  const chainField = (atom.chain || ' ').slice(0, 1);
  const resSeqField = String(atom.resSeq).padStart(4).slice(-4);
  const insField = (atom.insCode || ' ').slice(0, 1);
  return `${chainField}|${resSeqField}|${insField}|${nameField}|${altField}`;
}

/**
 * Full-field PDB fixed-column representability check: atom serial count, chain
 * (1 printable ASCII char), resn (1..3), atom name (1..4), altloc/insCode (<=1),
 * integer resSeq in [-999, 9999], 8.3f coordinates, 6.2f occupancy/bfactor, and
 * collision-free projected PDB atom identity (no two atoms merge on reparse).
 */
function pdbSerializationLimitError(atoms: ReadonlyArray<AtomRecord>): string | null {
  if (atoms.length > PDB_MAX_ATOM_SERIAL) {
    return `PDB format supports at most ${PDB_MAX_ATOM_SERIAL} atom serials (got ${atoms.length}); serials must not wrap or repeat. Use mmCIF instead (save <name>.cif).`;
  }
  const seenProjections = new Set<string>();
  for (const atom of atoms) {
    if (!Number.isInteger(atom.resSeq) || atom.resSeq < PDB_MIN_RESSEQ || atom.resSeq > PDB_MAX_RESSEQ) {
      return `PDB residue sequence number ${atom.resSeq} (atom ${atom.key}) is outside [${PDB_MIN_RESSEQ}, ${PDB_MAX_RESSEQ}] and would be truncated. Use mmCIF instead (save <name>.cif).`;
    }
    const chain = atom.chain || '';
    if (chain.trim().length !== 1 || !/^[\x21-\x7e]$/.test(chain.trim()) || chain !== chain.trim()) {
      return pdbFieldLimitError(
        `PDB chain identifier '${chain}' (atom ${atom.key}) must be a single non-space ASCII character; multi-character chain IDs cannot be represented without collision.`,
      );
    }
    const alt = atom.altloc || '';
    if (alt.trim().length > 1 || alt !== alt.trim()) {
      return pdbFieldLimitError(`PDB altLoc '${alt}' (atom ${atom.key}) exceeds 1 character.`);
    }
    const ins = atom.insCode || '';
    if (ins.trim().length > 1 || ins !== ins.trim()) {
      return pdbFieldLimitError(`PDB insertion code '${ins}' (atom ${atom.key}) exceeds 1 character.`);
    }
    const resn = atom.resn.trim();
    if (resn.length < 1 || resn.length > 3 || atom.resn !== resn) {
      return pdbFieldLimitError(`PDB residue name '${atom.resn}' (atom ${atom.key}) must be 1-3 characters.`);
    }
    const name = atom.name.trim();
    if (name.length < 1 || name.length > 4 || atom.name !== name) {
      return pdbFieldLimitError(`PDB atom name '${atom.name}' (atom ${atom.key}) must be 1-4 characters.`);
    }
    for (const [label, v] of [['x', atom.x], ['y', atom.y], ['z', atom.z]] as const) {
      if (!Number.isFinite(v) || v.toFixed(3).length > 8) {
        return pdbFieldLimitError(`PDB coordinate ${label}=${v} (atom ${atom.key}) exceeds 8.3f width [-999.999, 9999.999].`);
      }
    }
    if (!Number.isFinite(atom.occupancy) || atom.occupancy.toFixed(2).length > 6) {
      return pdbFieldLimitError(`PDB occupancy ${atom.occupancy} (atom ${atom.key}) exceeds 6.2f width.`);
    }
    if (!Number.isFinite(atom.bfactor) || atom.bfactor.toFixed(2).length > 6) {
      return pdbFieldLimitError(`PDB B-factor ${atom.bfactor} (atom ${atom.key}) exceeds 6.2f width.`);
    }
    const identity = pdbProjectedIdentity(atom);
    if (seenProjections.has(identity)) {
      return pdbFieldLimitError(
        `PDB projection collision at ${identity.replace(/\s/g, '_')} (atom ${atom.key}); two distinct atoms would share PDB chain/resSeq/insCode/name/altLoc.`,
      );
    }
    seenProjections.add(identity);
  }
  return null;
}

/** True iff atoms fit losslessly within PDB fixed-column field and uniqueness limits. */
export function canSerializeToPdb(atoms: ReadonlyArray<AtomRecord>): boolean {
  return pdbSerializationLimitError(atoms) === null;
}

/**
 * Serialize an ordered list of AtomRecords into a PDB coordinate file.
 * When `bonds` is supplied, emits standard PDB `CONECT` records for non-polymer
 * bonds, inter-residue bonds (disulfides / covalent ligands / metal coordination),
 * and any explicit multiple/aromatic bonds so chemical topology survives export.
 * Throws rather than wrapping/truncating when atom serials or resSeq exceed PDB limits.
 */
export function serializeAtomsToPdb(
  atoms: ReadonlyArray<AtomRecord>,
  bonds?: ReadonlyArray<AtomBond>,
): string {
  const limitError = pdbSerializationLimitError(atoms);
  if (limitError) throw new Error(limitError);
  const lines: string[] = [];
  const keyToSerial = new Map<string, number>();
  const keyToAtom = new Map<string, AtomRecord>();
  let serial = 0;
  for (const atom of atoms) {
    serial++;
    const serialNum = serial;
    keyToSerial.set(atom.key, serialNum);
    keyToAtom.set(atom.key, atom);
    const serialStr = String(serialNum).padStart(5);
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
  if (bonds && bonds.length > 0) {
    const conect = new Map<number, Set<number>>();
    const addEdge = (u: number, v: number) => {
      let set = conect.get(u);
      if (!set) {
        set = new Set();
        conect.set(u, set);
      }
      set.add(v);
    };
    for (const bond of bonds) {
      const sa = keyToSerial.get(bond.a);
      const sb = keyToSerial.get(bond.b);
      if (sa === undefined || sb === undefined || sa === sb) continue;
      const aa = keyToAtom.get(bond.a)!;
      const ab = keyToAtom.get(bond.b)!;
      const isSpecial =
        !aa.isPolymer ||
        !ab.isPolymer ||
        aa.residueKey !== ab.residueKey ||
        Boolean(bond.aromatic) ||
        (bond.order !== undefined && bond.order > 1);
      if (!isSpecial) continue;
      addEdge(sa, sb);
      addEdge(sb, sa);
    }
    const sortedSerials = [...conect.keys()].sort((a, b) => a - b);
    for (const s of sortedSerials) {
      const partners = [...conect.get(s)!].sort((a, b) => a - b);
      for (let i = 0; i < partners.length; i += 4) {
        const chunk = partners.slice(i, i + 4).map((p) => String(p).padStart(5)).join('');
        lines.push(`CONECT${String(s).padStart(5)}${chunk}`);
      }
    }
  }
  lines.push('END');
  return `${lines.join('\n')}\n`;
}

const DNA_RESN = new Set(['DA', 'DC', 'DG', 'DT', 'DI']);
const RNA_RESN = new Set(['A', 'C', 'G', 'U', 'I']);
const ORGANIC_BOND_ELEMS = new Set(['C', 'N', 'O', 'S', 'H', 'D', 'P']);

function polymerCifType(resn: string): string {
  const r = resn.trim().toUpperCase();
  if (DNA_RESN.has(r)) return 'polydeoxyribonucleotide';
  if (RNA_RESN.has(r)) return 'polyribonucleotide';
  return 'polypeptide(L)';
}

/** Format a mmCIF token (handles nucleic-acid names like C1' via double quotes). */
function cifToken(value: string): string {
  if (!value || value === '.' || value === '?') return "''";
  if (!/[\s"']/.test(value) && !/^[#$;?]/.test(value) && !value.startsWith('_')) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return `"${value.replace(/"/g, '')}"`;
}

function cifOptional(value: string | undefined): string {
  const v = (value || '').trim();
  return v ? cifToken(v) : '.';
}

/**
 * Serialize atoms (and non-polymer/inter-residue/multiple/coordination bonds) into
 * an mmCIF file that round-trips losslessly through Mol*'s mmCIF reader:
 * - `auth_asym_id` = `atom.chain`, `label_asym_id` preserves original mmCIF
 *   `labelAsymId` where non-colliding (otherwise a fresh non-colliding id), with
 *   a strict 1:1 `label_asym_id` <-> `label_entity_id` correspondence.
 * - Polymer `label_seq_id` is contiguous 1..N per `label_asym_id` (insertion-code
 *   safe: distinct monomers never share `label_seq_id`); non-polymer is `'.'`.
 * - `_struct_conn` uses the exact same `atom.key -> label_asym_id/label_seq_id`
 *   maps so `metalc` and `covale` partners always resolve.
 *
 * IMPORTANT: pass `bonds` whenever available. Omitting `bonds` skips `_struct_conn`
 * and Mol*'s mmCIF reader does NOT infer metal-coordination bonds geometrically
 * (e.g. 1CA2's 4 Zn coordination bonds would be lost).
 *
 * `conn_type_id` uses explicit typed `bond.kind` when present: coordination edges
 * (`kind === 'metal-coordination'`) always serialize as `metalc` so round-trip
 * re-parsing preserves their typed identity. Bonds without explicit `kind` fall
 * back to the `ORGANIC_BOND_ELEMS` element heuristic (`metalc` vs `covale`).
 * Note PDB `CONECT` has no coordination flag; lossless typed round-trip outside
 * in-memory `mergePreservedBonds` uses mmCIF.
 */
export function serializeAtomsToMmcif(
  atoms: ReadonlyArray<AtomRecord>,
  bonds?: ReadonlyArray<AtomBond>,
): string {
  interface AsymGroup {
    groupKey: string;
    preferredAsym: string;
    labelAsymId: string;
    entityId: string;
    type: 'polymer' | 'water' | 'non-polymer';
    polyType?: string;
  }
  const groups: AsymGroup[] = [];
  const groupIndexByKey = new Map<string, number>();
  const groupIndexByAtomIndex: number[] = new Array(atoms.length);
  const usedAsym = new Set<string>();
  let fallbackCounter = 1;

  const freshAsym = (): string => {
    for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
      if (!usedAsym.has(ch)) return ch;
    }
    while (usedAsym.has(`L${fallbackCounter}`)) fallbackCounter++;
    return `L${fallbackCounter}`;
  };

  const assignGroup = (idx: number, groupKey: string, preferredAsym: string, type: AsymGroup['type'], polyType?: string) => {
    let gi = groupIndexByKey.get(groupKey);
    if (gi === undefined) {
      const labelAsymId = preferredAsym && !usedAsym.has(preferredAsym) ? preferredAsym : freshAsym();
      usedAsym.add(labelAsymId);
      gi = groups.length;
      groupIndexByKey.set(groupKey, gi);
      groups.push({
        groupKey,
        preferredAsym,
        labelAsymId,
        entityId: String(groups.length + 1),
        type,
        ...(polyType ? { polyType } : {}),
      });
    }
    groupIndexByAtomIndex[idx] = gi;
  };

  // Polymer groups first so their original label_asym_id values take priority.
  atoms.forEach((a, idx) => {
    if (!a.isPolymer) return;
    const preferred = (a.labelAsymId ?? '').trim() || a.chain.trim() || 'A';
    const polyType = polymerCifType(a.resn);
    assignGroup(idx, `poly|${a.chain}|${preferred}|${polyType}`, preferred, 'polymer', polyType);
  });
  atoms.forEach((a, idx) => {
    if (a.isPolymer) return;
    const type = a.isSolvent ? 'water' : 'non-polymer';
    const preferred = (a.labelAsymId ?? '').trim();
    const resnKey = a.isSolvent ? 'HOH' : a.resn.trim();
    assignGroup(idx, `${type}|${resnKey}|${a.chain}|${preferred}`, preferred, type);
  });

  // Contiguous 1..N polymer label_seq_id per label_asym_id (same monomer -> same number).
  const seqByGroup = new Map<number, Map<string, number>>();
  const labelSeqByAtomIndex: string[] = new Array(atoms.length);
  const labelAsymByKey = new Map<string, string>();
  const labelSeqByKey = new Map<string, string>();
  const entityIdByAtomKey = new Map<string, string>();
  atoms.forEach((a, idx) => {
    const group = groups[groupIndexByAtomIndex[idx]!]!;
    let labelSeq = '.';
    if (group.type === 'polymer') {
      let residueMap = seqByGroup.get(groupIndexByAtomIndex[idx]!);
      if (!residueMap) {
        residueMap = new Map<string, number>();
        seqByGroup.set(groupIndexByAtomIndex[idx]!, residueMap);
      }
      let num = residueMap.get(a.residueKey);
      if (num === undefined) {
        num = residueMap.size + 1;
        residueMap.set(a.residueKey, num);
      }
      labelSeq = String(num);
    }
    labelSeqByAtomIndex[idx] = labelSeq;
    labelAsymByKey.set(a.key, group.labelAsymId);
    labelSeqByKey.set(a.key, labelSeq);
    entityIdByAtomKey.set(a.key, group.entityId);
  });

  const lines: string[] = ['data_MolStudio', '#'];
  if (groups.length > 0) {
    lines.push('loop_', '_entity.id', '_entity.type');
    for (const g of groups) lines.push(`${g.entityId} ${cifToken(g.type)}`);
    lines.push('#');
  }
  const polyGroups = groups.filter((g) => g.polyType);
  if (polyGroups.length > 0) {
    lines.push('loop_', '_entity_poly.entity_id', '_entity_poly.type');
    for (const g of polyGroups) lines.push(`${g.entityId} ${cifToken(g.polyType!)}`);
    lines.push('#');
  }

  lines.push(
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.id',
    '_atom_site.type_symbol',
    '_atom_site.label_atom_id',
    '_atom_site.label_alt_id',
    '_atom_site.label_comp_id',
    '_atom_site.label_asym_id',
    '_atom_site.label_entity_id',
    '_atom_site.label_seq_id',
    '_atom_site.pdbx_PDB_ins_code',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.occupancy',
    '_atom_site.B_iso_or_equiv',
    '_atom_site.auth_seq_id',
    '_atom_site.auth_asym_id',
    '_atom_site.auth_atom_id',
    '_atom_site.pdbx_PDB_model_num',
  );
  atoms.forEach((a, index) => {
    const group = groups[groupIndexByAtomIndex[index]!]!;
    const row = [
      a.isPolymer ? 'ATOM' : 'HETATM',
      String(index + 1),
      cifToken(a.elem.trim().toUpperCase() || 'C'),
      cifToken(a.name),
      cifOptional(a.altloc),
      cifToken(a.resn.trim()),
      cifToken(group.labelAsymId),
      entityIdByAtomKey.get(a.key)!,
      labelSeqByAtomIndex[index]!,
      cifOptional(a.insCode),
      a.x.toFixed(3),
      a.y.toFixed(3),
      a.z.toFixed(3),
      (Number.isFinite(a.occupancy) ? a.occupancy : 1).toFixed(2),
      (Number.isFinite(a.bfactor) ? a.bfactor : 0).toFixed(2),
      String(a.resSeq),
      cifToken(a.chain || 'A'),
      cifToken(a.name),
      '1',
    ];
    lines.push(row.join(' '));
  });
  lines.push('#');

  if (bonds && bonds.length > 0) {
    const byKey = new Map(atoms.map((a) => [a.key, a]));
    const sconn: string[] = [];
    const partnerCols = (x: AtomRecord): string[] => [
      cifToken(labelAsymByKey.get(x.key) ?? x.chain ?? 'A'),
      labelSeqByKey.get(x.key) ?? '.',
      String(x.resSeq),
      cifToken(x.resn.trim()),
      cifToken(x.name),
      cifOptional(x.altloc),
      cifOptional(x.insCode),
    ];
    let n = 0;
    for (const bond of bonds) {
      const a1 = byKey.get(bond.a);
      const a2 = byKey.get(bond.b);
      if (!a1 || !a2 || a1.key === a2.key) continue;
      const isSpecial =
        !a1.isPolymer ||
        !a2.isPolymer ||
        a1.residueKey !== a2.residueKey ||
        Boolean(bond.aromatic) ||
        (bond.order !== undefined && bond.order > 1) ||
        bond.kind === 'metal-coordination';
      if (!isSpecial) continue;
      const isMetal =
        bond.kind === 'metal-coordination' ||
        !ORGANIC_BOND_ELEMS.has(a1.elem.trim().toUpperCase()) ||
        !ORGANIC_BOND_ELEMS.has(a2.elem.trim().toUpperCase());
      const connType = isMetal ? 'metalc' : 'covale';
      n++;
      const order = bond.order === 2 ? 'doub' : bond.order === 3 ? 'trip' : bond.order === 1 ? 'sing' : '?';
      sconn.push([String(n), connType, ...partnerCols(a1), ...partnerCols(a2), order].join(' '));
    }
    if (sconn.length > 0) {
      lines.push(
        'loop_',
        '_struct_conn.id',
        '_struct_conn.conn_type_id',
        '_struct_conn.ptnr1_label_asym_id',
        '_struct_conn.ptnr1_label_seq_id',
        '_struct_conn.ptnr1_auth_seq_id',
        '_struct_conn.ptnr1_label_comp_id',
        '_struct_conn.ptnr1_label_atom_id',
        '_struct_conn.pdbx_ptnr1_label_alt_id',
        '_struct_conn.pdbx_ptnr1_PDB_ins_code',
        '_struct_conn.ptnr2_label_asym_id',
        '_struct_conn.ptnr2_label_seq_id',
        '_struct_conn.ptnr2_auth_seq_id',
        '_struct_conn.ptnr2_label_comp_id',
        '_struct_conn.ptnr2_label_atom_id',
        '_struct_conn.pdbx_ptnr2_label_alt_id',
        '_struct_conn.pdbx_ptnr2_PDB_ins_code',
        '_struct_conn.pdbx_value_order',
        ...sconn,
      );
      lines.push('#');
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Use PDB for round-trips when representable, otherwise lossless mmCIF (serials/resSeq safe). */
export function serializeAtomsForRoundTrip(
  atoms: ReadonlyArray<AtomRecord>,
  bonds: ReadonlyArray<AtomBond>,
): { format: 'pdb' | 'mmcif'; sourceText: string } {
  if (canSerializeToPdb(atoms)) {
    return { format: 'pdb', sourceText: serializeAtomsToPdb(atoms, bonds) };
  }
  return { format: 'mmcif', sourceText: serializeAtomsToMmcif(atoms, bonds) };
}

export { mergePreservedBonds } from '../../domain/bondMerge';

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

interface PreparedObjectRemoval {
  index: number;
  objectId: string;
  objectName: string;
  removedCount: number;
  replacement: DomainObject | null;
}

/**
 * Prepare all object updates for atom removal without mutating `ctx.state`.
 * Preserves explicit bond orders & aromatic flags from each source object.
 */
async function prepareAtomRemovals(
  ctx: Parameters<CommandHandler>[0],
  selection: AtomSelection,
): Promise<PreparedObjectRemoval[]> {
  const state = ctx.state;
  const plan: PreparedObjectRemoval[] = [];

  for (let i = state.objects.length - 1; i >= 0; i--) {
    const obj = state.objects[i]!;
    const dropKeys = selection.get(obj.id);
    if (!dropKeys || dropKeys.size === 0) continue;
    const remaining = obj.atoms.filter((a) => !dropKeys.has(a.key));
    const removedCount = obj.atoms.length - remaining.length;
    if (removedCount === 0) continue;
    if (remaining.length === 0) {
      plan.push({
        index: i,
        objectId: obj.id,
        objectName: obj.name,
        removedCount,
        replacement: null,
      });
      continue;
    }
    const keptKeys = new Set(remaining.map((a) => a.key));
    const survivingBonds = obj.bonds.filter((b) => keptKeys.has(b.a) && keptKeys.has(b.b));
    const { format, sourceText } = serializeAtomsForRoundTrip(remaining, survivingBonds);
    const parsed = await ctx.parseStructure({
      objectId: obj.id,
      name: obj.name,
      format,
      sourceText,
      sourceHash: hashText(sourceText),
      revision: obj.revision + 1,
    });
    const mergedBonds = mergePreservedBonds(parsed.object.bonds, survivingBonds, parsed.object.byKey);
    plan.push({
      index: i,
      objectId: obj.id,
      objectName: obj.name,
      removedCount,
      replacement: {
        ...parsed.object,
        bonds: mergedBonds,
        sourceUrl: obj.sourceUrl,
        superpose: undefined,
      },
    });
  }
  return plan;
}

function commitAtomRemovals(
  state: DomainState,
  plan: ReadonlyArray<PreparedObjectRemoval>,
): { removedAtoms: number; removedObjects: string[]; updatedObjects: string[] } {
  let removedAtoms = 0;
  const removedObjects: string[] = [];
  const updatedObjects: string[] = [];
  for (const step of plan) {
    removedAtoms += step.removedCount;
    if (!step.replacement) {
      removeObject(state, step.objectId);
      removedObjects.push(step.objectName);
    } else {
      const idx = state.objects.findIndex((o) => o.id === step.objectId);
      if (idx >= 0) {
        state.objects[idx] = step.replacement;
        preserveObjectAnnotations(state, step.replacement);
        markStructureChanged(state, step.objectId);
        updatedObjects.push(step.objectName);
      }
    }
  }
  // Drop cross-object links whose endpoints no longer exist after atom removal
  // (e.g. `remove` of a linked atom or partial source-atom removal).
  if (state.interObjectBonds) {
    state.interObjectBonds = pruneInvalidInterObjectLinks(state.interObjectBonds, state.objects);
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
  const plan = await prepareAtomRemovals(ctx, selection);
  if (plan.length === 0) {
    return { status: 'ok', message: `remove: 0 atoms matched '${expr}'.` };
  }
  const { removedAtoms, removedObjects, updatedObjects } = commitAtomRemovals(ctx.state, plan);
  ctx.markChanged();
  const details: string[] = [];
  if (updatedObjects.length) details.push(`updated ${updatedObjects.join(', ')}`);
  if (removedObjects.length) details.push(`removed empty object(s) ${removedObjects.join(', ')}`);
  return {
    status: 'ok',
    message: `Removed ${removedAtoms} atom${removedAtoms === 1 ? '' : 's'} (${details.join('; ')}).`,
  };
};

function nextFreeChain(used: Set<string>): string {
  for (const ch of CHAIN_ALPHABET) {
    if (!used.has(ch)) return ch;
  }
  return 'Z';
}

function collectSelectionWithBonds(
  objects: ReadonlyArray<DomainObject>,
  selection: AtomSelection,
): {
  atoms: AtomRecord[];
  bonds: AtomBond[];
  warnings: string[];
  /** Per-source-object exact old atom key -> new atom key mapping. */
  keyMapsByObject: Map<string, Map<string, string>>;
} {
  const atoms: AtomRecord[] = [];
  const bonds: AtomBond[] = [];
  const warnings: string[] = [];
  const usedChains = new Set<string>();
  const keyMapsByObject = new Map<string, Map<string, string>>();

  for (const obj of objects) {
    const keys = selection.get(obj.id);
    if (!keys || keys.size === 0) continue;
    const objPicked = obj.atoms.filter((a) => keys.has(a.key));
    if (objPicked.length === 0) continue;

    // Remap chain IDs that collide with chains already contributed by an earlier object.
    const chainRemap = new Map<string, string>();
    const objChains = new Set(objPicked.map((a) => a.chain));
    for (const ch of objChains) {
      if (usedChains.has(ch)) {
        const fresh = nextFreeChain(usedChains);
        chainRemap.set(ch, fresh);
        usedChains.add(fresh);
        warnings.push(`Remapped chain '${ch || '(blank)'}' from ${obj.name} → '${fresh}' to avoid residue collision.`);
      } else {
        usedChains.add(ch);
      }
    }

    const oldToNewKey = new Map<string, string>();
    for (const atom of objPicked) {
      const mappedChain = chainRemap.get(atom.chain) ?? atom.chain;
      const newKey =
        mappedChain === atom.chain
          ? atom.key
          : `${mappedChain}:${atom.resi}:${atom.resn}:${atom.name}${atom.altloc ? `:${atom.altloc}` : ''}`;
      oldToNewKey.set(atom.key, newKey);
      keyMapsByObject.set(obj.id, oldToNewKey);
      atoms.push(
        mappedChain === atom.chain
          ? atom
          : {
              ...atom,
              chain: mappedChain,
              key: newKey,
              residueKey: `${mappedChain}|${atom.resi}`,
            },
      );
    }

    for (const bond of obj.bonds) {
      const a = oldToNewKey.get(bond.a);
      const b = oldToNewKey.get(bond.b);
      if (a && b && a !== b) {
        bonds.push({
          a,
          b,
          ...(bond.order !== undefined ? { order: bond.order } : {}),
          ...(bond.aromatic ? { aromatic: true } : {}),
          ...(bond.kind ? { kind: bond.kind } : {}),
        });
      }
    }
  }
  return { atoms, bonds, warnings, keyMapsByObject };
}

/**
 * Compute cross-boundary covalent links severed by an `extract` move.
 * Uses the exact per-source `oldToNewKey` mapping from
 * `collectSelectionWithBonds` (never guesses key remaps) and only considers
 * covalent edges (`bond.kind !== 'metal-coordination'`).
 */
function collectCutBondLinks(
  sourceObjects: ReadonlyArray<DomainObject>,
  selection: AtomSelection,
  keyMapsByObject: ReadonlyMap<string, ReadonlyMap<string, string>>,
  removalPlan: ReadonlyArray<PreparedObjectRemoval>,
  newObjectId: string,
): InterObjectCovalentLink[] {
  const links: InterObjectCovalentLink[] = [];
  for (const obj of sourceObjects) {
    const oldToNewKey = keyMapsByObject.get(obj.id);
    const dropped = selection.get(obj.id);
    if (!oldToNewKey || !dropped || dropped.size === 0) continue;
    const step = removalPlan.find((p) => p.objectId === obj.id);
    // If the whole source object disappears, no coexisting source endpoint remains.
    if (!step || !step.replacement) continue;
    const survivingKeys = new Set(
      obj.atoms
        .map((a) => a.key)
        .filter((k) => !dropped.has(k) && step.replacement!.byKey.has(k)),
    );
    for (const bond of obj.bonds) {
      if (!isCovalentBond(bond)) continue;
      const aNew = oldToNewKey.get(bond.a);
      const bNew = oldToNewKey.get(bond.b);
      const orderPart = bond.order !== undefined ? { order: bond.order } : {};
      if (aNew && survivingKeys.has(bond.b)) {
        links.push({
          a: { objectId: newObjectId, atomKey: aNew },
          b: { objectId: obj.id, atomKey: bond.b },
          source: 'cut-bond',
          ...orderPart,
        });
      } else if (bNew && survivingKeys.has(bond.a)) {
        links.push({
          a: { objectId: newObjectId, atomKey: bNew },
          b: { objectId: obj.id, atomKey: bond.a },
          source: 'cut-bond',
          ...orderPart,
        });
      }
    }
  }
  return links;
}

async function createObjectFromSelection(
  ctx: Parameters<CommandHandler>[0],
  rawName: string,
  expr: string,
  extractFromSource: boolean,
): Promise<CommandRunResult> {
  const name = rawName.trim();
  if (!name) throw new Error(`Usage: ${extractFromSource ? 'extract' : 'create'} <name>, <selection>`);
  const selection = evaluateSelectionText(expr, createSelectionEvalContext(ctx.state));
  const {
    atoms: picked,
    bonds: pickedBonds,
    warnings,
    keyMapsByObject,
  } = collectSelectionWithBonds(ctx.state.objects, selection);
  if (picked.length === 0) {
    throw new Error(`${extractFromSource ? 'extract' : 'create'}: selection '${expr}' matched 0 atoms.`);
  }

  // Prepare phase: parse the new object AND (for extract) all updated source objects
  // BEFORE mutating ctx.state, so any failure leaves state completely untouched.
  const { format, sourceText } = serializeAtomsForRoundTrip(picked, pickedBonds);
  const existing = new Set(ctx.state.objects.map((o) => o.id));
  const objectId = makeObjectId(name, existing);
  const parsedNew = await ctx.parseStructure({
    objectId,
    name,
    format,
    sourceText,
    sourceHash: hashText(sourceText),
  });
  const newObject: DomainObject = {
    ...parsedNew.object,
    bonds: mergePreservedBonds(parsedNew.object.bonds, pickedBonds, parsedNew.object.byKey),
  };

  const removalPlan = extractFromSource ? await prepareAtomRemovals(ctx, selection) : [];
  // Policy: `extract` moves atoms out of a coexisting source object, so explicit
  // covalent bonds severed by that move are recorded as `cut-bond` links between
  // the two surviving objects. `create` copies a subset into an independent copy
  // while leaving the source (and its intra-object covalent bond) intact, so
  // `create` deliberately does NOT create copy-to-source covalent links.
  const cutLinks = extractFromSource
    ? collectCutBondLinks(
        ctx.state.objects,
        selection,
        keyMapsByObject,
        removalPlan,
        newObject.id,
      )
    : [];

  // Atomic commit phase: all parses succeeded; mutate state synchronously.
  ctx.state.objects.push(newObject);
  ctx.state.objectVisible.set(newObject.id, true);
  const addedCartoon = applyDefaultCartoon(ctx.state, newObject);
  if (addedCartoon === 0) {
    const mask = ensureMask(ctx.state, newObject.id);
    for (const atom of newObject.atoms) mask.sticks.add(atom.key);
  }
  if (extractFromSource && removalPlan.length > 0) {
    commitAtomRemovals(ctx.state, removalPlan);
  }
  for (const link of cutLinks) addInterObjectCovalentLink(ctx.state, link);
  ctx.markChanged();
  return {
    status: 'ok',
    message: `${extractFromSource ? 'Extracted' : 'Created'} object '${newObject.name}' (${newObject.atoms.length} atoms, ${newObject.residueCount} residues).`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** `create <name>, <selection>` — copy selected atoms (and explicit bonds) into a new object. */
export const createHandler: CommandHandler = async (ctx, args) => {
  if (args.length !== 2) throw new Error('Usage: create <name>, <selection>');
  return createObjectFromSelection(ctx, argText(args[0]), argText(args[1]), false);
};

/** `extract <name>, <selection>` — atomically move selected atoms into a new object. */
export const extractHandler: CommandHandler = async (ctx, args) => {
  if (args.length !== 2) throw new Error('Usage: extract <name>, <selection>');
  return createObjectFromSelection(ctx, argText(args[0]), argText(args[1]), true);
};

/** `save <filename>[, <selection>]` — download selected atoms as PDB (with CONECT) or mmCIF. */
export const saveHandler: CommandHandler = (ctx, args): CommandRunResult => {
  const usage = 'Usage: save <filename.pdb|filename.cif>[, <selection>]';
  if (args.length < 1 || args.length > 2) throw new Error(usage);
  let filename = argText(args[0]).trim();
  if (!filename) throw new Error(usage);
  const isMmcif = /\.(cif|mmcif)$/i.test(filename);
  if (!isMmcif && !/\.(pdb|ent)$/i.test(filename)) filename = `${filename}.pdb`;
  const expr = args.length === 2 ? argText(args[1]).trim() : 'all';
  const selection = evaluateSelectionText(expr || 'all', createSelectionEvalContext(ctx.state));
  const { atoms: picked, bonds: pickedBonds, warnings } = collectSelectionWithBonds(ctx.state.objects, selection);
  if (picked.length === 0) {
    throw new Error(`save: selection '${expr || 'all'}' matched 0 atoms.`);
  }
  const text = isMmcif ? serializeAtomsToMmcif(picked, pickedBonds) : serializeAtomsToPdb(picked, pickedBonds);
  if (typeof Blob !== 'undefined' && typeof document !== 'undefined') {
    const mime = isMmcif ? 'chemical/x-cif;charset=utf-8' : 'chemical/x-pdb;charset=utf-8';
    downloadBlob(filename, new Blob([text], { type: mime }));
  }
  return {
    status: 'ok',
    message: isMmcif
      ? `Saved ${picked.length} atoms to ${filename} (mmCIF, current coordinates).`
      : `Saved ${picked.length} atoms to ${filename} (PDB with CONECT, current coordinates).`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
};

/** `get_area [<selection>][, solvent|molecular]` — Shrake–Rupley SASA in Å². */
export const getAreaHandler: CommandHandler = async (ctx, args): Promise<CommandRunResult> => {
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
  let areasByObject: Map<string, Map<string, number>> | null =
    ctx.computeSasa ? await ctx.computeSasa(selection, mode) : null;
  if (!areasByObject) {
    areasByObject = new Map();
    for (const obj of ctx.state.objects) {
      const keys = selection.get(obj.id);
      if (!keys || keys.size === 0) continue;
      // Compute occlusion against the full owning object so buried atoms report 0 Å².
      areasByObject.set(obj.id, shrakeRupleyAreas(obj.atoms, probe, keys));
    }
  }
  let totalArea = 0;
  let polarArea = 0;
  let apolarArea = 0;
  for (const obj of ctx.state.objects) {
    const keys = selection.get(obj.id);
    if (!keys || keys.size === 0) continue;
    const areas = areasByObject.get(obj.id);
    for (const atom of obj.atoms) {
      if (!keys.has(atom.key)) continue;
      const a = areas?.get(atom.key) ?? 0;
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

/**
 * `clashes [<selection>][, cutoff=2.2]` — detect non-bonded heavy-atom steric
 * clashes both within each object and across different loaded objects using a
 * global 3D spatial index.
 */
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

  // Build global heavy-atom index across all loaded objects so inter-object
  // clashes (e.g. protein in Object A + docked ligand in Object B) are detected.
  const entries: { obj: DomainObject; atom: AtomRecord; x: number; y: number; z: number }[] = [];
  // Unified COVALENT adjacency over composite `${objectId}\0${atomKey}` nodes:
  // per-object covalent `obj.bonds` (excluding metal-coordination edges) plus
  // valid recorded inter-object covalent links. Cross-object proximity is NEVER
  // used to infer bonds here (AC4).
  const nodeId = (objId: string, atomKey: string): string => `${objId}\u0000${atomKey}`;
  const covAdj = new Map<string, Set<string>>();
  const linkEdge = (na: string, nb: string): void => {
    if (na === nb) return;
    if (!covAdj.has(na)) covAdj.set(na, new Set());
    if (!covAdj.has(nb)) covAdj.set(nb, new Set());
    covAdj.get(na)!.add(nb);
    covAdj.get(nb)!.add(na);
  };
  for (const obj of ctx.state.objects) {
    for (const b of obj.bonds) {
      // Only covalent bonds exclude 1-2/1-3 contacts; a metal coordination bridge
      // must not mask clashes between two coordinating donors (#31 AC4).
      if (!isCovalentBond(b)) continue;
      if (!obj.byKey.has(b.a) || !obj.byKey.has(b.b)) continue;
      linkEdge(nodeId(obj.id, b.a), nodeId(obj.id, b.b));
    }
    for (const atom of obj.atoms) {
      if (!atom.isHydrogen) entries.push({ obj, atom, x: atom.x, y: atom.y, z: atom.z });
    }
  }
  const rawLinkCount = ctx.state.interObjectBonds?.length ?? 0;
  const validLinks = pruneInvalidInterObjectLinks(ctx.state.interObjectBonds, ctx.state.objects);
  for (const l of validLinks) {
    linkEdge(nodeId(l.a.objectId, l.a.atomKey), nodeId(l.b.objectId, l.b.atomKey));
  }

  // 1-2 (1 covalent hop) or 1-3 (2 covalent hops), regardless of how those
  // hops are split between intra-object bonds and recorded inter-object links.
  const is12Or13Global = (nodeA: string, nodeB: string): boolean => {
    const n1 = covAdj.get(nodeA);
    if (!n1) return false;
    if (n1.has(nodeB)) return true;
    for (const mid of n1) {
      if (covAdj.get(mid)?.has(nodeB)) return true;
    }
    return false;
  };

  const rows: {
    values: Record<string, string | number>;
    members: AtomSelection;
    distance: number;
    overlap: number;
  }[] = [];
  const overlaySelection: AtomSelection = new Map();
  const multiObj = ctx.state.objects.length > 1;
  const formatAtom = (obj: DomainObject, a: AtomRecord) =>
    `${multiObj ? `${obj.name}/` : ''}${a.chain || '-'}:${a.resn}${a.resi}:${a.name}`;

  if (entries.length >= 2) {
    const grid = buildSpatialGrid(entries, Math.max(cutoff, 3.0));
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i++) {
      const ea = entries[i]!;
      const selKeys = selection.get(ea.obj.id);
      if (!selKeys || !selKeys.has(ea.atom.key)) continue;
      const res = grid.find(ea.x, ea.y, ea.z, cutoff);
      for (let k = 0; k < res.count; k++) {
        const j = res.indices[k]!;
        if (j === i) continue;
        const eb = entries[j]!;
        const idA = `${ea.obj.id}|${ea.atom.key}`;
        const idB = `${eb.obj.id}|${eb.atom.key}`;
        const pairKey = idA < idB ? `${idA}<>${idB}` : `${idB}<>${idA}`;
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);

        if (ea.obj.id === eb.obj.id) {
          // Preserve existing intra-object altloc / same-residue-name exclusions
          // unchanged (cross-object altloc/name handling is not altered here).
          if (ea.atom.altloc && eb.atom.altloc && ea.atom.altloc !== eb.atom.altloc) continue;
          if (
            ea.atom.chain === eb.atom.chain &&
            ea.atom.resi === eb.atom.resi &&
            ea.atom.name === eb.atom.name
          ) {
            continue;
          }
        }
        if (is12Or13Global(nodeId(ea.obj.id, ea.atom.key), nodeId(eb.obj.id, eb.atom.key))) {
          continue;
        }
        const d = Math.sqrt(res.squaredDistances[k]!);
        const vdwSum = vdwRadiusOf(ea.atom.elem) + vdwRadiusOf(eb.atom.elem);
        const overlap = Math.max(0, vdwSum - d);
        const members: AtomSelection = new Map();
        addKeys(members, ea.obj.id, [ea.atom.key]);
        addKeys(members, eb.obj.id, [eb.atom.key]);
        addKeys(overlaySelection, ea.obj.id, [ea.atom.key]);
        addKeys(overlaySelection, eb.obj.id, [eb.atom.key]);
        rows.push({
          distance: d,
          overlap,
          members,
          values: {
            atomA: formatAtom(ea.obj, ea.atom),
            atomB: formatAtom(eb.obj, eb.atom),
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
  const resultWarnings: string[] = [];
  if (rows.length > 200) resultWarnings.push(`Showing 200 closest clashes out of ${rows.length}.`);
  if (multiObj && validLinks.length === 0) {
    resultWarnings.push(
      'clashes: cross-object 1–2/1–3 exclusion applies only to recorded inter-object covalent links (from extract or explicit registration); proximity alone is never used to infer covalent bonds between separate objects.',
    );
  }
  const ignoredLinkCount = rawLinkCount - validLinks.length;
  if (ignoredLinkCount > 0) {
    resultWarnings.push(
      `clashes: ignored ${ignoredLinkCount} invalid inter-object covalent link${ignoredLinkCount === 1 ? '' : 's'} referencing missing objects or atoms.`,
    );
  }
  const result = makeResult(ctx.state, {
    tool: 'interactions',
    title: `Clashes ≤ ${cutoff} Å (${expr})`,
    subtitle:
      rows.length === 0
        ? `No non-bonded heavy-atom clashes within ${cutoff} Å.`
        : `${rows.length} non-bonded heavy-atom clash${rows.length === 1 ? '' : 'es'} within ${cutoff} Å (intra- and inter-object; excluding covalent 1–2/1–3 pairs over object covalent bonds and ${validLinks.length} recorded inter-object covalent link${validLinks.length === 1 ? '' : 's'}).`,
    parameters: { engine: 'clash-screen', selection: expr, cutoff },
    warnings: resultWarnings,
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
 * Multi-chain BLOSUM62 Gotoh sequence alignment followed by PyMOL-style
 * iterative Horn-Kabsch outlier rejection (`cutoff` is in RMS multiples,
 * matching PyMOL `align(..., cutoff=2.0, cycles=5)`).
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
        throw new Error(`align: cutoff must be a positive RMS multiple ≤ 10 (got '${token}').`);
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

  const matched = matchMultiChainSequencePairs(mobile, reference, fitAtoms);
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

  const chainSummary =
    matched.chainPairs && matched.chainPairs.length > 0
      ? matched.chainPairs.map(([a, b]) => `${a || '-'}→${b || '-'}`).join(', ')
      : '';
  const result = makeResult(ctx.state, {
    tool: 'superpose',
    title: `Align ${mobile.name} → ${reference.name}`,
    subtitle: `RMSD ${fitted.rmsdAfter.toFixed(3)} Å (${fitted.activePairs.length} atoms after ${cycles} cycle${cycles === 1 ? '' : 's'}, cutoff ${cutoff}×RMS, ${fitted.rejectedCount} outliers rejected${chainSummary ? `, chains ${chainSummary}` : ''}; initial ${fitted.rmsdBefore.toFixed(3)} Å).`,
    parameters: {
      mobile: mobile.name,
      reference: reference.name,
      fitAtoms,
      cycles,
      cutoffRmsMultiple: cutoff,
      chainPairs: chainSummary,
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
    message: `Aligned ${mobile.name} onto ${reference.name}${chainSummary ? ` (${chainSummary})` : ''}: RMSD = ${fitted.rmsdAfter.toFixed(3)} Å (${fitted.activePairs.length} atoms, ${fitted.rejectedCount} rejected over ${cycles} cycles at ${cutoff}×RMS; before ${fitted.rmsdBefore.toFixed(3)} Å).`,
  };
};
