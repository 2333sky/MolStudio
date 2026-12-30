import { inferCovalentBondPairs } from './bonds';
/**
 * Atom identity and atom-set primitives shared by the pure domain layer,
 * the selection/command engines and the Mol* adapter.
 *
 * An AtomKey is stable for a given structure revision:
 *   `${chain}:${resi}:${resn}:${name}` (+ `:${altloc}` when altloc is set)
 * where `resi` = sequence number + insertion code (e.g. "25" or "25A").
 * Objects scope keys (keys are not globally unique across objects).
 */

export type SecondaryStructureCode = 'H' | 'S' | 'L' | '';

export interface AtomRecord {
  key: string;
  objectId: string;
  /** Atom serial / `_atom_site.id` from the source model (0 when absent). */
  id: number;
  chain: string;
  /** Residue sequence identifier including insertion code, e.g. "25A". */
  resi: string;
  resSeq: number;
  insCode: string;
  resn: string;
  name: string;
  altloc: string;
  elem: string;
  x: number;
  y: number;
  z: number;
  isPolymer: boolean;
  isSolvent: boolean;
  isOrganic: boolean;
  isHydrogen: boolean;
  residueKey: string;
  /** Isotropic B-factor / pLDDT column from the source record (0 when absent). */
  bfactor: number;
  /** Occupancy (`q` selector), 0..1, 1 when absent. */
  occupancy: number;
  /** Segment identifier (SEGID column for PDB, `label_asym_id` for mmCIF). */
  segi: string;
  /** Original mmCIF `label_asym_id` from Mol* when available (distinct from `chain` = `auth_asym_id`). */
  labelAsymId?: string;
  /**
   * Polymer `_atom_site.label_seq_id` for mmCIF only; undefined for PDB
   * (where Mol* linearizes or omits label_seq_id, making it unreliable as chain context).
   */
  labelSeqId?: number;
  /**
   * Mol* `MoleculeType` numeric value (0=Unknown, 1=Other, 2=Water, 3=Ion, 4=Lipid,
   * 5=Protein, 6=RNA, 7=DNA, 8=PNA, 9=Saccharide; verified against molstar 5.14
   * `model/types.js`), when derived by Mol*; undefined in pure PDB fallback.
   */
  moleculeType?: number;
  /** Normalized lowercase CCD `_chem_comp.type` string (e.g. `'rna linking'`, `'dna linking'`), when available. */
  chemCompType?: string;
  /** Secondary structure code; `''` when unassigned. */
  ss: SecondaryStructureCode;
}

/** Atom key material before an object id is attached. */
export interface RawAtom {
  /** Atom serial / `_atom_site.id` from the source model (0 when absent). */
  id?: number;
  chain: string;
  resSeq: number;
  insCode: string;
  resn: string;
  name: string;
  altloc: string;
  elem: string;
  x: number;
  y: number;
  z: number;
  isPolymer: boolean;
  isSolvent: boolean;
  bfactor?: number;
  occupancy?: number;
  segi?: string;
  labelAsymId?: string;
  /** Polymer `_atom_site.label_seq_id` for mmCIF only. */
  labelSeqId?: number;
  /** Mol* `MoleculeType` numeric value (5=Protein, 6=RNA, 7=DNA), when available. */
  moleculeType?: number;
  /** Normalized lowercase CCD `_chem_comp.type` string, when available. */
  chemCompType?: string;
  ss?: string;
}

/** Typed bond semantics; `undefined` (legacy / omitted) means ordinary covalent. */
export type BondKind = 'covalent' | 'metal-coordination';

/** Raw bond as indices into the raw atom array passed to finalizeAtoms. */
export interface RawBond {
  a: number;
  b: number;
  /** Formal bond order from Mol* (1, 2, 3, ...), when available. */
  order?: number;
  /** True when Mol* flagged this bond as aromatic (`BondType.Flag.Aromatic`). */
  aromatic?: boolean;
  /** Bond kind; only set on coordination edges (or explicit `'covalent'`) to keep legacy literals clean. */
  kind?: BondKind;
}

/** Runtime bond edge (covalent or typed metal-coordination via `kind`; undefined kind means covalent). */
export interface AtomBond {
  a: string;
  b: string;
  /** Formal bond order from Mol* (1, 2, 3, ...), when available. */
  order?: number;
  /** True when Mol* flagged this bond as aromatic (`BondType.Flag.Aromatic`). */
  aromatic?: boolean;
  /** Bond kind; undefined is treated as legacy/ordinary covalent for compatibility. */
  kind?: BondKind;
}

/** True for ordinary covalent bonds (including legacy bonds without `kind`). */
export function isCovalentBond(bond: { kind?: BondKind }): boolean {
  return bond.kind !== 'metal-coordination';
}

/** True only for typed metal-coordination edges. */
export function isMetalCoordinationBond(bond: { kind?: BondKind }): boolean {
  return bond.kind === 'metal-coordination';
}

export interface AtomTable {
  atoms: AtomRecord[];
  byKey: Map<string, AtomRecord>;
  chains: string[];
  residueCount: number;
  /** Sorted, de-duplicated runtime bonds (covalent + typed coordination) between finalized atom keys. */
  bonds: AtomBond[];
}

export const SOLVENT_RESN = new Set([
  'HOH', 'WAT', 'H2O', 'TIP', 'TIP3', 'TIP4', 'SOL', 'DOD', 'SPC', 'T3P',
]);

export function normalizeResi(resSeq: number, insCode: string): string {
  const ic = insCode && insCode !== '.' && insCode !== '?' ? insCode.trim() : '';
  return `${resSeq}${ic}`;
}

export function makeAtomKey(a: {
  chain: string;
  resi: string;
  resn: string;
  name: string;
  altloc?: string;
}): string {
  const base = `${a.chain}:${a.resi}:${a.resn}:${a.name}`;
  return a.altloc ? `${base}:${a.altloc}` : base;
}

export function residueKeyOf(chain: string, resi: string): string {
  return `${chain}|${resi}`;
}

/** Turn raw atom rows into finalized AtomRecords with unique keys and residue flags. */
function normalizeSecondaryStructure(value: unknown): SecondaryStructureCode {
  if (value === 'H' || value === 'S' || value === 'L' || value === '') return value;
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (code === 'H') return 'H';
  if (code === 'S' || code === 'E' || code === 'B') return 'S';
  if (code === 'L' || code === 'C') return 'L';
  return '';
}

export function finalizeAtoms(
  objectId: string,
  raw: RawAtom[],
  rawBonds: ReadonlyArray<RawBond> = [],
): AtomTable {
  const n = raw.length;
  const residueHasCarbon = new Map<string, boolean>();
  const resiByIndex = new Array<string>(n);
  let lastRawChain: string | undefined;
  let lastResSeq = NaN;
  let lastRawIns: string | undefined;
  let lastResi = '';
  let lastRawRk = '';
  for (let i = 0; i < n; i++) {
    const a = raw[i]!;
    const resi =
      a.chain === lastRawChain && a.resSeq === lastResSeq && a.insCode === lastRawIns
        ? lastResi
        : normalizeResi(a.resSeq, a.insCode);
    const rawRk =
      a.chain === lastRawChain && resi === lastResi ? lastRawRk : residueKeyOf(a.chain, resi);
    lastRawChain = a.chain;
    lastResSeq = a.resSeq;
    lastRawIns = a.insCode;
    lastResi = resi;
    lastRawRk = rawRk;
    resiByIndex[i] = resi;
    if (a.elem.toUpperCase() === 'C') residueHasCarbon.set(rawRk, true);
    else if (!residueHasCarbon.has(rawRk)) residueHasCarbon.set(rawRk, false);
  }
  const seen = new Map<string, number>();
  const atoms: AtomRecord[] = new Array(n);
  const byKey = new Map<string, AtomRecord>();
  const finalKeyByRawIndex: string[] = new Array(n);
  const chains: string[] = [];
  const chainSet = new Set<string>();
  const residueSet = new Set<string>();

  let prevRawResn: string | undefined;
  let prevResn = '';
  let prevChain: string | undefined;
  let prevResi = '';
  let prevRk = '';
  for (let i = 0; i < n; i++) {
    const a = raw[i]!;
    const resi = resiByIndex[i]!;
    const rawResn = a.resn;
    const resn = rawResn === prevRawResn ? prevResn : (prevRawResn = rawResn, prevResn = rawResn.trim().toUpperCase());
    const name = a.name.trim();
    const altloc = a.altloc && a.altloc !== '.' && a.altloc !== '?' ? a.altloc.trim() : '';
    const chain = a.chain.trim();
    const elem = a.elem.trim().toUpperCase();
    const isPolymer = a.isPolymer;
    const isSolvent = a.isSolvent || SOLVENT_RESN.has(resn);
    const rk = chain === prevChain && resi === prevResi ? prevRk : (prevChain = chain, prevResi = resi, prevRk = residueKeyOf(chain, resi));
    const isOrganic = !isPolymer && !isSolvent && !!residueHasCarbon.get(rk);
    const baseKey = `${chain}:${resi}:${resn}:${name}${altloc ? `:${altloc}` : ''}`;
    const count = seen.get(baseKey) ?? 0;
    let key = count > 0 ? `${baseKey}#${count + 1}` : baseKey;
    if (byKey.has(key)) {
      let suffix = count + 2;
      while (byKey.has(`${baseKey}#${suffix}`)) suffix++;
      key = `${baseKey}#${suffix}`;
    }
    seen.set(baseKey, count + 1);
    finalKeyByRawIndex[i] = key;
    const atom: AtomRecord = {
      key,
      objectId,
      id: Number.isFinite(a.id) ? Number(a.id) : 0,
      chain,
      resi,
      resSeq: a.resSeq,
      insCode: a.insCode === '.' || a.insCode === '?' ? '' : a.insCode,
      resn,
      name,
      altloc,
      elem,
      x: a.x,
      y: a.y,
      z: a.z,
      isPolymer,
      isSolvent,
      isOrganic,
      isHydrogen: elem === 'H' || elem === 'D',
      residueKey: rk,
      bfactor: a.bfactor ?? 0,
      occupancy: Number.isFinite(a.occupancy) ? Number(a.occupancy) : 1,
      segi: a.segi ?? '',
      ...(a.moleculeType !== undefined ? { moleculeType: a.moleculeType } : {}),
      ...(a.chemCompType !== undefined ? { chemCompType: a.chemCompType } : {}),
      ss: normalizeSecondaryStructure(a.ss),
    };
    if (a.labelAsymId) atom.labelAsymId = a.labelAsymId;
    if (a.labelSeqId !== undefined) atom.labelSeqId = a.labelSeqId;
    atoms[i] = atom;
    byKey.set(key, atom);
    if (!chainSet.has(chain)) {
      chainSet.add(chain);
      chains.push(chain);
    }
    residueSet.add(rk);
  }

  // Rank raw indices by finalized key string so bond dedup/sort avoids repeated
  // string-pair comparisons. Keys are unique above, so raw-index pairs are 1:1
  // with finalized key pairs.
  const sortedIndices = new Array<number>(n);
  for (let i = 0; i < n; i++) sortedIndices[i] = i;
  sortedIndices.sort((ia, ib) => {
    const ka = finalKeyByRawIndex[ia]!;
    const kb = finalKeyByRawIndex[ib]!;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const rankByRaw = new Uint32Array(n);
  for (let r = 0; r < n; r++) rankByRaw[sortedIndices[r]!] = r;

  const bondSeen = new Map<number, number>();
  const staged: AtomBond[] = [];
  const minRanks: number[] = [];
  const maxRanks: number[] = [];
  const pushBond = (rb: RawBond): void => {
    const ia = rb.a;
    const ib = rb.b;
    const ka = finalKeyByRawIndex[ia];
    const kb = finalKeyByRawIndex[ib];
    if (!ka || !kb || ia === ib) return;
    const ra = rankByRaw[ia]!;
    const rbRank = rankByRaw[ib]!;
    const loRaw = ia < ib ? ia : ib;
    const hiRaw = ia < ib ? ib : ia;
    const id = loRaw * n + hiRaw;
    const existingIdx = bondSeen.get(id);
    if (existingIdx !== undefined) {
      // Keep first-wins order/aromatic behavior; never silently drop a coordination kind.
      const prev = staged[existingIdx]!;
      if (rb.kind === 'metal-coordination' && prev.kind !== 'metal-coordination') {
        prev.kind = 'metal-coordination';
      } else if (rb.kind && !prev.kind) {
        prev.kind = rb.kind;
      }
      return;
    }
    bondSeen.set(id, staged.length);
    const aFirst = ra < rbRank;
    staged.push({
      a: aFirst ? ka : kb,
      b: aFirst ? kb : ka,
      ...(typeof rb.order === 'number' && rb.order > 0 ? { order: rb.order } : {}),
      ...(rb.aromatic ? { aromatic: true } : {}),
      ...(rb.kind ? { kind: rb.kind } : {}),
    });
    minRanks.push(aFirst ? ra : rbRank);
    maxRanks.push(aFirst ? rbRank : ra);
  };
  // Runtime bond graph = Mol* connectivity (template/metal bonds) + a
  // PyMOL-compatible distance pass for elongated deposited bonds.
  for (let i = 0; i < rawBonds.length; i++) pushBond(rawBonds[i]!);
  const inferred = inferCovalentBondPairs(raw);
  for (let i = 0; i < inferred.length; i++) pushBond(inferred[i]!);

  const order = new Array<number>(staged.length);
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((i, j) => minRanks[i]! - minRanks[j]! || maxRanks[i]! - maxRanks[j]!);
  const bonds = new Array<AtomBond>(staged.length);
  for (let i = 0; i < order.length; i++) bonds[i] = staged[order[i]!]!;
  return { atoms, byKey, chains, residueCount: residueSet.size, bonds };
}

/** A selection is a per-object set of atom keys. */
export type AtomSelection = Map<string, Set<string>>;

export interface AtomPosition {
  x: number;
  y: number;
  z: number;
}

class AtomPositionsView implements ReadonlyMap<string, AtomPosition> {
  readonly [Symbol.toStringTag] = 'Map';
  constructor(private readonly byKey: ReadonlyMap<string, AtomRecord>) {}

  get size(): number {
    return this.byKey.size;
  }

  get(key: string): AtomPosition | undefined {
    const atom = this.byKey.get(key);
    return atom ? { x: atom.x, y: atom.y, z: atom.z } : undefined;
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  *[Symbol.iterator](): IterableIterator<[string, AtomPosition]> {
    for (const [key, atom] of this.byKey) yield [key, { x: atom.x, y: atom.y, z: atom.z }];
  }

  entries(): IterableIterator<[string, AtomPosition]> {
    return this[Symbol.iterator]();
  }

  *keys(): IterableIterator<string> {
    for (const key of this.byKey.keys()) yield key;
  }

  *values(): IterableIterator<AtomPosition> {
    for (const atom of this.byKey.values()) yield { x: atom.x, y: atom.y, z: atom.z };
  }

  forEach(callbackfn: (value: AtomPosition, key: string, map: ReadonlyMap<string, AtomPosition>) => void, thisArg?: unknown): void {
    for (const [key, atom] of this.byKey) {
      callbackfn.call(thisArg, { x: atom.x, y: atom.y, z: atom.z }, key, this);
    }
  }
}

/**
 * Read-only `key -> {x, y, z}` view backed directly by `byKey` (1:1 with
 * `finalizeAtoms` keys) without pre-allocating one object per atom and a
 * second multi-million-entry Map. Coordinates are read on access, so callers
 * must not mutate `byKey` atom coordinates in place without replacing `byKey`.
 */
export function atomPositionsByKey(byKey: ReadonlyMap<string, AtomRecord>): ReadonlyMap<string, AtomPosition> {
  return new AtomPositionsView(byKey);
}

export function emptySelection(): AtomSelection {
  return new Map();
}

export function cloneSelection(sel: AtomSelection): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [obj, keys] of sel) {
    if (keys.size > 0) out.set(obj, new Set(keys));
  }
  return out;
}

export function selectionSize(sel: AtomSelection): number {
  let n = 0;
  for (const keys of sel.values()) n += keys.size;
  return n;
}

export function selectionIsEmpty(sel: AtomSelection): boolean {
  for (const keys of sel.values()) if (keys.size > 0) return false;
  return true;
}

export function addKeys(sel: AtomSelection, objectId: string, keys: Iterable<string>): void {
  let set = sel.get(objectId);
  if (!set) {
    set = new Set();
    sel.set(objectId, set);
  }
  for (const k of keys) set.add(k);
}

export function selectionUnion(a: AtomSelection, b: AtomSelection): AtomSelection {
  const out = cloneSelection(a);
  for (const [obj, keys] of b) addKeys(out, obj, keys);
  return out;
}

export function selectionIntersect(a: AtomSelection, b: AtomSelection): AtomSelection {
  const out: AtomSelection = new Map();
  for (const [obj, keys] of a) {
    const other = b.get(obj);
    if (!other) continue;
    const hit = new Set<string>();
    for (const k of keys) if (other.has(k)) hit.add(k);
    if (hit.size) out.set(obj, hit);
  }
  return out;
}

export function selectionSubtract(a: AtomSelection, b: AtomSelection): AtomSelection {
  const out = cloneSelection(a);
  for (const [obj, keys] of b) {
    const set = out.get(obj);
    if (!set) continue;
    for (const k of keys) set.delete(k);
    if (set.size === 0) out.delete(obj);
  }
  return out;
}

export function selectionToggle(base: AtomSelection, delta: AtomSelection): AtomSelection {
  const out = cloneSelection(base);
  for (const [obj, keys] of delta) {
    let set = out.get(obj);
    if (!set) {
      set = new Set();
      out.set(obj, set);
    }
    for (const k of keys) {
      if (set.has(k)) set.delete(k);
      else set.add(k);
    }
    if (set.size === 0) out.delete(obj);
  }
  return out;
}

export function selectionsEqual(a: AtomSelection, b: AtomSelection): boolean {
  const aSize = selectionSize(a);
  const bSize = selectionSize(b);
  if (aSize !== bSize) return false;
  for (const [obj, keys] of a) {
    const other = b.get(obj);
    if (!other || other.size !== keys.size) return false;
    for (const k of keys) if (!other.has(k)) return false;
  }
  return true;
}

export function selectionToAtomSets(
  sel: AtomSelection,
  revisionOf: (objectId: string) => number | undefined,
): { objectId: string; topologyRevision: string; keys: string[] }[] {
  const out: { objectId: string; topologyRevision: string; keys: string[] }[] = [];
  const ids = [...sel.keys()].sort();
  for (const objectId of ids) {
    const keys = [...(sel.get(objectId) ?? [])].sort();
    if (!keys.length) continue;
    out.push({
      objectId,
      topologyRevision: String(revisionOf(objectId) ?? 0),
      keys,
    });
  }
  return out;
}

export function atomSetsToSelection(
  sets: { objectId: string; keys: string[] }[],
): AtomSelection {
  const sel: AtomSelection = new Map();
  for (const s of sets) addKeys(sel, s.objectId, s.keys);
  return sel;
}
