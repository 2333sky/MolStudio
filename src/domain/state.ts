import { COLOR_MAP, DEFAULT_STICK_RADIUS } from './constants';
import { DEFAULT_BACKGROUND } from './lighting';
import type { AtomRecord, AtomTable } from './atoms';
import { cloneSelection, emptySelection, type AtomSelection, type AtomBond } from './atoms';
import type {
  AnalysisResultView,
  CommandStatus,
  LightingSettings,
  NamedSelectionView,
  OverlayInfo,
  RepKind,
  ResultColumn,
  ToolId,
  ClippingSettings,
  CameraProjectionMode,
} from './types';
import type { SceneRecord } from './scenes';
import { cloneScene } from './scenes';
import { DEFAULT_CLIPPING } from './clipping';
import { cloneSurfaceColoring, emptySurfaceColoring, removeObjectFromSurfaceColoring } from './surfaceColoring';
import { normalizeStoredSuperpose, type SuperposeMetadata } from './superpose';
import {
  cloneGraphicsSettings,
  legacyLightingToGraphicsSettings,
  type GraphicsSettingsV1,
} from './graphicsSettings';

export const REP_KINDS: RepKind[] = [
  'cartoon',
  'sticks',
  'spheres',
  'surface',
  'lines',
  'ribbon',
  'labels',
  'dots',
  'mesh',
];

export interface LigandInstance {
  id: string;
  label: string;
  chain: string;
  resi: string;
  resn: string;
}

/**
 * Provenance of an object's bond topology:
 * - `'authoritative'`: bonds represent the complete declared topology, including an
 *   explicitly empty graph (`bonds: []`) for structures whose atoms are expected to
 *   be isolated. `bymolecule` walks the provided graph as-is and never infers edges.
 * - `'inferred'`: topology was produced by load-time geometric inference (e.g. PDB
 *   fallback). `bymolecule` uses the provided graph directly when present and only
 *   falls back to local inference when no graph is provided.
 * - `'unavailable'`: no usable bond topology is available. `neighbor`/`bound_to` keep
 *   throwing for missing bond connectivity, while `bymolecule` builds a local
 *   temporary geometric inference graph without mutating stored topology.
 */
export type BondTopologyStatus = 'authoritative' | 'inferred' | 'unavailable';

export interface DomainObject {
  id: string;
  name: string;
  format: 'pdb' | 'mmcif' | 'unknown';
  sourceText: string;
  sourceUrl?: string;
  sourceHash?: string;
  revision: number;
  atoms: AtomRecord[];
  byKey: Map<string, AtomRecord>;
  /** Runtime-only bond graph (covalent + typed metal-coordination via `kind`; never serialized; project schema stays v1). */
  bonds: ReadonlyArray<AtomBond>;
  /** Provenance of `bonds`; defaults to `'authoritative'` in `createDomainObject`. */
  bondTopologyStatus?: BondTopologyStatus;
  chains: string[];
  residueCount: number;
  hasLigand: boolean;
  hasPlddt: boolean;
  ligandInstances: LigandInstance[];
  title?: string;
  /** Rigid Superpose fit applied to this object's coordinates (if any). */
  superpose?: SuperposeMetadata;
}

export interface StructureLoadInfo {
  table: AtomTable;
  bonds?: ReadonlyArray<AtomBond>;
  bondTopologyStatus?: BondTopologyStatus;
  warnings: string[];
  title?: string;
  hasLigand: boolean;
  hasPlddt: boolean;
}

/** One atom endpoint of an inter-object covalent link. */
export interface InterObjectAtomRef {
  objectId: string;
  atomKey: string;
}

/**
 * Explicit covalent connection between two DIFFERENT coexisting objects.
 *
 * Stored on `DomainState.interObjectBonds` (never inside a single object's
 * `obj.bonds`, whose keys all belong to one object). Links come only from
 * explicit covalent topology (`extract` cut-bond recording, explicit API
 * registration, or file/structure metadata) — never from proximity alone.
 *
 * Lifecycle matches runtime `DomainObject.bonds`:
 * - deep-copied by `cloneDomain` (undo/redo snapshots and command transactions);
 * - pruned by `removeObject` and `pruneInvalidInterObjectLinks`;
 * - NOT serialized into project schema v1 files (re-parsed from `sourceText`
 *   on reopen, like `obj.bonds`). Scene records store styles/camera only and
 *   do not replace topology.
 */
export interface InterObjectCovalentLink {
  a: InterObjectAtomRef;
  b: InterObjectAtomRef;
  source: 'cut-bond' | 'explicit' | 'metadata';
  order?: number;
}

/** True unless a bond is explicitly typed as a metal-coordination edge. */
export function isCovalentBond(bond: AtomBond): boolean {
  return bond.kind !== 'metal-coordination';
}

function canonicalLinkEndpoints(
  a: InterObjectAtomRef,
  b: InterObjectAtomRef,
): { a: InterObjectAtomRef; b: InterObjectAtomRef } | null {
  if (!a.objectId || !b.objectId || !a.atomKey || !b.atomKey) return null;
  if (a.objectId === b.objectId) return null;
  return a.objectId < b.objectId ? { a: { ...a }, b: { ...b } } : { a: { ...b }, b: { ...a } };
}

function linkPairKey(a: InterObjectAtomRef, b: InterObjectAtomRef): string {
  return `${a.objectId}\u0000${a.atomKey}\u0001${b.objectId}\u0000${b.atomKey}`;
}

/**
 * Filter out dangling, self-object or duplicate links whose endpoint objects
 * or atoms do not currently exist. Returns a new array; does not mutate input.
 */
export function pruneInvalidInterObjectLinks(
  links: ReadonlyArray<InterObjectCovalentLink> | undefined,
  objects: ReadonlyArray<Pick<DomainObject, 'id' | 'byKey'>>,
): InterObjectCovalentLink[] {
  if (!links || links.length === 0) return [];
  const byId = new Map<string, Pick<DomainObject, 'id' | 'byKey'>>();
  for (const obj of objects) byId.set(obj.id, obj);
  const out: InterObjectCovalentLink[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (!link?.a || !link?.b) continue;
    const canon = canonicalLinkEndpoints(link.a, link.b);
    if (!canon) continue;
    const objA = byId.get(canon.a.objectId);
    const objB = byId.get(canon.b.objectId);
    if (!objA || !objB) continue;
    if (!objA.byKey.has(canon.a.atomKey) || !objB.byKey.has(canon.b.atomKey)) continue;
    const key = linkPairKey(canon.a, canon.b);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(
      canon.a.objectId === link.a.objectId && canon.a.atomKey === link.a.atomKey
        ? link
        : { ...link, a: canon.a, b: canon.b },
    );
  }
  return out;
}

/**
 * Idempotently register an explicit cross-object covalent link on `state`.
 * Validates that both objects and both atom keys currently exist and that the
 * link crosses object boundaries; canonicalizes endpoint order. Returns true
 * when a new link was added, false when invalid or already present.
 */
export function addInterObjectCovalentLink(
  state: Pick<DomainState, 'objects' | 'interObjectBonds'>,
  link: InterObjectCovalentLink,
): boolean {
  const canon = canonicalLinkEndpoints(link.a, link.b);
  if (!canon) return false;
  const objA = state.objects.find((o) => o.id === canon.a.objectId);
  const objB = state.objects.find((o) => o.id === canon.b.objectId);
  if (!objA || !objB || !objA.byKey.has(canon.a.atomKey) || !objB.byKey.has(canon.b.atomKey)) {
    return false;
  }
  const existing = pruneInvalidInterObjectLinks(state.interObjectBonds, state.objects);
  const key = linkPairKey(canon.a, canon.b);
  if (existing.some((l) => linkPairKey(l.a, l.b) === key)) {
    // Keep existing list pruned while remaining idempotent on content.
    state.interObjectBonds = existing;
    return false;
  }
  existing.push({
    a: canon.a,
    b: canon.b,
    source: link.source,
    ...(link.order !== undefined ? { order: link.order } : {}),
  });
  state.interObjectBonds = existing;
  return true;
}

export function buildLigandInstances(atoms: AtomRecord[]): LigandInstance[] {
  const out: LigandInstance[] = [];
  const seen = new Set<string>();
  for (const a of atoms) {
    if (!a.isOrganic) continue;
    const key = `${a.chain}|${a.resi}|${a.resn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: `${a.chain}:${a.resi}`, label: a.resn, chain: a.chain, resi: a.resi, resn: a.resn });
  }
  return out;
}

export function createDomainObject(params: {
  id: string;
  name: string;
  format: 'pdb' | 'mmcif' | 'unknown';
  sourceText: string;
  sourceUrl?: string;
  sourceHash?: string;
  revision?: number;
  info: StructureLoadInfo;
}): { object: DomainObject; warnings: string[] } {
  const { info } = params;
  const ligandInstances = buildLigandInstances(info.table.atoms);
  const object: DomainObject = {
    id: params.id,
    name: params.name,
    format: params.format,
    sourceText: params.sourceText,
    sourceUrl: params.sourceUrl,
    sourceHash: params.sourceHash,
    revision: params.revision ?? 1,
    atoms: info.table.atoms,
    byKey: info.table.byKey,
    bonds: info.bonds ?? info.table.bonds ?? [],
    bondTopologyStatus: info.bondTopologyStatus ?? 'authoritative',
    chains: info.table.chains,
    residueCount: info.table.residueCount,
    hasLigand: info.hasLigand || ligandInstances.length > 0,
    hasPlddt: info.hasPlddt,
    ligandInstances,
    title: info.title,
  };
  return { object, warnings: info.warnings };
}

export interface NamedSelectionInternal {
  id: string;
  name: string;
  expression?: string;
  source: NamedSelectionView['source'];
  members: AtomSelection;
  highlightEnabled: boolean;
}

export interface MeasurementAtomRef {
  objectId: string;
  key: string;
  chain: string;
  resi: string;
  resn: string;
  name: string;
}

export interface MeasurementInternal {
  id: string;
  name: string;
  kind: 'distance' | 'angle' | 'dihedral';
  atoms: MeasurementAtomRef[];
  value: number;
  unit: string;
  overlayId: string;
  resultId: string;
}

/**
 * One atom end of an analysis row, as a structured tuple.
 *
 * Atom keys are only unique inside one object, so a row is identified by
 * `objectId` + `key` (never by the renamable object name). `resi` carries the
 * insertion code ("25A"), and `altloc` is '' when the atom has none.
 */
export interface ResultRowAtomEnd {
  role: 'ligand' | 'partner' | 'environment' | 'reference';
  objectId: string;
  objectName: string;
  key: string;
  chain: string;
  resi: string;
  resn: string;
  name: string;
  altloc: string;
}

/**
 * Machine-readable provenance of one row: the atom ends it was computed from,
 * the unrounded values behind the display columns, and why an optional column
 * is empty. Absent on results written before this was recorded.
 */
export interface ResultRowIdentity {
  ends: ResultRowAtomEnd[];
  /** Unrounded values, keyed by machine column name (e.g. `distance`). */
  machine: Record<string, number | string>;
  /** Column key → reason the cell is empty (e.g. `angle`). */
  missing?: Record<string, string>;
  /**
   * Why this identity does not satisfy the shape its tool requires (a legacy
   * project, a hand-edited file). The row still exports, labelled `incomplete`,
   * instead of pretending to be a complete audit record.
   */
  incomplete?: string[];
}

/**
 * One resolved input selection of an analysis, snapshotted when the result was
 * computed. Output rows only name the atoms that produced a row, so without
 * this snapshot a non-contacting input atom could not be recovered and two
 * different selections on the same structure would look identical.
 */
export interface ResultInputSelection {
  /** What the selection means to the computation. */
  role: 'reference' | 'ligand';
  /** Expression the user typed; absent when the current selection was used. */
  expression?: string;
  /** Object id → sorted atom keys of the resolved selection. */
  atoms: Record<string, string[]>;
}

/** Source metadata of one input object, snapshotted when the result was computed. */
export interface ResultInputSource {
  name: string;
  sourceHash?: string;
  atomCount: number;
}

export interface ResultRowInternal {
  id: string;
  values: Record<string, string | number>;
  members: AtomSelection;
  identity?: ResultRowIdentity;
}

export interface ResultProvenance {
  toolId: string;
  algorithm: string;
  algorithmVersion: string;
  parameters: Record<string, string | number | boolean | null>;
  units: string[];
  objectIds: string[];
  topologyRevisions: Record<string, number>;
  /** 128-bit fingerprint of coordinates + topology at result creation (optional for legacy files). */
  structureSignatures?: Record<string, string>;
  /** Resolved input selections at computation time (optional for legacy files). */
  inputSelections?: ResultInputSelection[];
  /** Source metadata of each input object at computation time (optional for legacy files). */
  inputSources?: Record<string, ResultInputSource>;
}

export interface AnalysisResultInternal {
  id: string;
  tool: string;
  title: string;
  subtitle: string;
  columns: ResultColumn[];
  rows: ResultRowInternal[];
  overlayId?: string;
  warnings: string[];
  canExportCsv: boolean;
  canSaveSelection: boolean;
  canShowSticks: boolean;
  provenance: ResultProvenance;
}

export interface OverlayInternal {
  id: string;
  label: string;
  kind: OverlayInfo['kind'];
  visible: boolean;
  resultId?: string;
  members: AtomSelection;
  color: string;
  /** Ligand selection driving native interaction visuals (interactions only). */
  ligand?: AtomSelection;
  /** Distance cutoff (Å) used for the native interaction computation. */
  cutoff?: number;
  /** Whether per-contact distance labels are drawn in the 3D scene. */
  showLabels?: boolean;
  /** Which interactions engine produced this overlay (interactions only). */
  engine?: 'native' | 'geometric';
}

export interface DomainCounters {
  measurement: number;
  result: number;
  overlay: number;
  selection: number;
  scene: number;
}

export interface DomainState {
  objects: DomainObject[];
  /** Runtime-only cross-object covalent links (see InterObjectCovalentLink). */
  interObjectBonds?: InterObjectCovalentLink[];
  selections: NamedSelectionInternal[];
  currentSelection: AtomSelection;
  masks: Map<string, Record<RepKind, Set<string>>>;
  colors: Map<string, Map<string, string>>;
  /**
   * PyMOL's atom-level `<rep>_color` settings: object id → rep → atom key → hex.
   * A representation override wins over the atom color for that rep only, and
   * an absent key means "follow the atom color" (`cartoon_color = -1`).
   */
  repColors: Map<string, Map<RepKind, Map<string, string>>>;
  /**
   * PyMOL's object-level color (`CObject::Color`, the `cColorObject` layer):
   * object id → hex. It is the lowest-priority layer — an atom only inherits it
   * when it has no atom color and no `<rep>_color` override for the rep.
   */
  objectColors: Map<string, string>;
  objectVisible: Map<string, boolean>;
  labels: Map<string, Map<string, string>>;
  measurements: MeasurementInternal[];
  results: AnalysisResultInternal[];
  overlays: OverlayInternal[];
  customColors: Map<string, string>;
  lighting: LightingSettings;
  graphics: GraphicsSettingsV1;
  clipping: ClippingSettings;
  surfaceColoring: import('./surfaceColoring').SurfaceColoringState;
  fieldReports: Record<string, import('./electrostatics/report').ElectrostaticFieldReport>;
  cameraMode: CameraProjectionMode;
  stickRadius: number;
  scenes: SceneRecord[];
  projectName: string;
  counters: DomainCounters;
  changeCounter: number;
}

export function emptyMaskRecord(): Record<RepKind, Set<string>> {
  // Built from REP_KINDS so every representation (including ones added later)
  // always has a set, and no caller can forget a key.
  return Object.fromEntries(REP_KINDS.map((kind) => [kind, new Set<string>()])) as Record<
    RepKind,
    Set<string>
  >;
}

export function emptyDomain(projectName = 'Untitled'): DomainState {
  return {
    objects: [],
    selections: [],
    currentSelection: emptySelection(),
    masks: new Map(),
    colors: new Map(),
    repColors: new Map(),
    objectColors: new Map(),
    objectVisible: new Map(),
    labels: new Map(),
    measurements: [],
    results: [],
    overlays: [],
    customColors: new Map(),
    lighting: { preset: 'classic', background: DEFAULT_BACKGROUND },
    graphics: legacyLightingToGraphicsSettings({ preset: 'classic', background: DEFAULT_BACKGROUND }),
    clipping: { ...DEFAULT_CLIPPING },
    surfaceColoring: emptySurfaceColoring(),
    fieldReports: {},
    cameraMode: 'perspective',
    stickRadius: DEFAULT_STICK_RADIUS,
    scenes: [],
    projectName,
    counters: { measurement: 0, result: 0, overlay: 0, selection: 0, scene: 0 },
    changeCounter: 0,
  };
}

export function cloneDomain(s: DomainState): DomainState {
  const masks: DomainState['masks'] = new Map();
  for (const [id, rec] of s.masks) {
    const copy = {} as Record<RepKind, Set<string>>;
    for (const kind of REP_KINDS) copy[kind] = new Set(rec[kind] ?? []);
    masks.set(id, copy);
  }
  const colors: DomainState['colors'] = new Map();
  for (const [id, map] of s.colors) colors.set(id, new Map(map));
  const repColors: DomainState['repColors'] = new Map();
  for (const [id, byKind] of s.repColors) {
    const byKindCopy = new Map<RepKind, Map<string, string>>();
    for (const [kind, map] of byKind) byKindCopy.set(kind, new Map(map));
    repColors.set(id, byKindCopy);
  }
  const labels: DomainState['labels'] = new Map();
  for (const [id, map] of s.labels) labels.set(id, new Map(map));

  return {
    // Atom arrays, byKey indexes, bond graphs, chains and ligand instances are
    // treated as immutable: coordinate changes replace the array (copy-on-write,
    // see applyTransformToAtoms), so snapshots can share them. This keeps undo
    // history cheap in both time and memory for large structures.
    objects: s.objects.map((o) => ({
      ...o,
      superpose: o.superpose
        ? {
            ...o.superpose,
            transform: {
              rotation: [...o.superpose.transform.rotation] as typeof o.superpose.transform.rotation,
              translation: [...o.superpose.transform.translation] as typeof o.superpose.transform.translation,
            },
          }
        : undefined,
    })),
    // Deep-copy link records and their nested endpoint refs so undo snapshots
    // and command-transaction work states never share mutable link objects.
    interObjectBonds: s.interObjectBonds?.map((l) => ({
      ...l,
      a: { ...l.a },
      b: { ...l.b },
    })),
    selections: s.selections.map((sel) => ({
      ...sel,
      members: cloneSelection(sel.members),
    })),
    currentSelection: cloneSelection(s.currentSelection),
    masks,
    colors,
    repColors,
    objectColors: new Map(s.objectColors),
    objectVisible: new Map(s.objectVisible),
    labels,
    measurements: s.measurements.map((m) => ({ ...m, atoms: m.atoms.map((a) => ({ ...a })) })),
    results: s.results.map((r) => ({
      ...r,
      columns: r.columns.map((c) => ({ ...c })),
      rows: r.rows.map((row) => ({
        ...row,
        values: { ...row.values },
        members: cloneSelection(row.members),
        ...(row.identity ? { identity: cloneRowIdentity(row.identity) } : {}),
      })),
      warnings: [...r.warnings],
      provenance: cloneProvenance(r.provenance),
    })),
    overlays: s.overlays.map((o) => ({
      ...o,
      members: cloneSelection(o.members),
      ...(o.ligand ? { ligand: cloneSelection(o.ligand) } : {}),
    })),
    customColors: new Map(s.customColors),
    lighting: { ...s.lighting },
    graphics: cloneGraphicsSettings(s.graphics),
    clipping: { ...s.clipping },
    surfaceColoring: cloneSurfaceColoring(s.surfaceColoring),
    fieldReports: { ...(s.fieldReports ?? {}) },
    cameraMode: s.cameraMode,
    stickRadius: s.stickRadius,
    scenes: s.scenes.map(cloneScene),
    projectName: s.projectName,
    counters: { ...s.counters },
    changeCounter: s.changeCounter,
  };
}

function selectionSetCount(sel: ReadonlyMap<string, ReadonlySet<string>>): number {
  let count = 0;
  for (const keys of sel.values()) count += keys.size;
  return count;
}

/**
 * Estimated snapshot-owned incremental bytes for history budgeting.
 * Intentionally excludes copy-on-write shared structures (`atoms`, `byKey`,
 * `bonds`, `sourceText`, chains) which are shared by reference across snapshots
 * and counted once per object shell instead. Only O(collection sizes) reads are
 * performed — never per-atom iteration — so evaluating a stack of 100 snapshots
 * is sub-millisecond even on multi-million-atom structures.
 */
export function estimateDomainSnapshotBytes(s: DomainState): number {
  let bytes = 8192; // DomainState + lighting/clipping/graphics/counters shells.
  bytes += s.objects.length * 512;
  for (const sel of s.selections) bytes += 512 + selectionSetCount(sel.members) * 48;
  bytes += selectionSetCount(s.currentSelection) * 48;
  for (const rec of s.masks.values()) {
    bytes += 768;
    for (const kind of REP_KINDS) bytes += (rec[kind]?.size ?? 0) * 48;
  }
  for (const map of s.colors.values()) bytes += 96 + map.size * 64;
  for (const byKind of s.repColors.values()) {
    bytes += 96 + byKind.size * 64;
    for (const map of byKind.values()) bytes += map.size * 64;
  }
  bytes += s.objectColors.size * 64 + s.objectVisible.size * 64 + s.customColors.size * 64;
  for (const map of s.labels.values()) bytes += 96 + map.size * 64;
  for (const m of s.measurements) bytes += 256 + m.atoms.length * 128;
  for (const r of s.results) {
    bytes += 1024 + r.columns.length * 128 + r.warnings.length * 32;
    for (const row of r.rows) bytes += 384 + selectionSetCount(row.members) * 48;
  }
  for (const o of s.overlays) {
    bytes += 384 + selectionSetCount(o.members) * 48 + (o.ligand ? selectionSetCount(o.ligand) * 48 : 0);
  }
  bytes += s.scenes.length * 2048;
  return Math.round(bytes);
}

export function findObject(state: DomainState, id: string): DomainObject | undefined {
  return state.objects.find((o) => o.id === id);
}

/** Structured identity of one atom end of an analysis row. */
export function makeRowAtomEnd(
  role: ResultRowAtomEnd['role'],
  obj: Pick<DomainObject, 'id' | 'name'>,
  atom: AtomRecord,
): ResultRowAtomEnd {
  return {
    role,
    objectId: obj.id,
    objectName: obj.name,
    key: atom.key,
    chain: atom.chain,
    resi: atom.resi,
    resn: atom.resn,
    name: atom.name,
    altloc: atom.altloc,
  };
}
export function findObjectByName(state: DomainState, name: string): DomainObject | undefined {
  return state.objects.find((o) => o.id === name) ?? state.objects.find((o) => o.name === name)
    ?? state.objects.find((o) => o.name.toLowerCase() === name.toLowerCase());
}

export function ensureMask(state: DomainState, objectId: string): Record<RepKind, Set<string>> {
  let rec = state.masks.get(objectId);
  if (!rec) {
    rec = emptyMaskRecord();
    state.masks.set(objectId, rec);
  }
  return rec;
}

export function ensureColors(state: DomainState, objectId: string): Map<string, string> {
  let map = state.colors.get(objectId);
  if (!map) {
    map = new Map();
    state.colors.set(objectId, map);
  }
  return map;
}

/** Per-representation color overrides (PyMOL `<rep>_color`) for one object. */
export function ensureRepColors(state: DomainState, objectId: string, kind: RepKind): Map<string, string> {
  let byKind = state.repColors.get(objectId);
  if (!byKind) {
    byKind = new Map();
    state.repColors.set(objectId, byKind);
  }
  let map = byKind.get(kind);
  if (!map) {
    map = new Map();
    byKind.set(kind, map);
  }
  return map;
}

export function ensureLabels(state: DomainState, objectId: string): Map<string, string> {
  let map = state.labels.get(objectId);
  if (!map) {
    map = new Map();
    state.labels.set(objectId, map);
  }
  return map;
}

/** Resolve a palette name, custom color name or #hex to normalized #rrggbb. */
export function resolveColorHex(name: string, custom?: Map<string, string>): string | null {
  const raw = name.trim();
  if (!raw) return null;
  if (raw.startsWith('#')) {
    const hex = raw.slice(1);
    if (/^[0-9a-fA-F]{6}$/.test(hex)) return `#${hex.toLowerCase()}`;
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      return `#${hex.split('').map((c) => c + c).join('').toLowerCase()}`;
    }
    return null;
  }
  const key = raw.toLowerCase();
  if (custom && custom.has(key)) return custom.get(key) ?? null;
  const builtin = COLOR_MAP[key];
  return builtin ?? null;
}

/** Object id slug derived from a source name/id. */
export function makeObjectId(sourceId: string, existing: Set<string>): string {
  const base = sourceId.trim().toLowerCase().replace(/[^a-z0-9]+/g, '') || 'obj';
  let id = base;
  let n = 2;
  while (existing.has(id)) id = `${base}${n++}`;
  return id;
}

/** Remove an object and all domain state that only makes sense with its atoms. */
export function removeObject(state: DomainState, objectId: string): void {
  state.objects = state.objects.filter((o) => o.id !== objectId);
  if (state.interObjectBonds) {
    state.interObjectBonds = state.interObjectBonds.filter(
      (l) => l.a.objectId !== objectId && l.b.objectId !== objectId,
    );
  }
  state.masks.delete(objectId);
  state.colors.delete(objectId);
  state.repColors.delete(objectId);
  state.objectColors.delete(objectId);
  state.labels.delete(objectId);
  state.objectVisible.delete(objectId);
  state.currentSelection.delete(objectId);
  state.surfaceColoring = removeObjectFromSurfaceColoring(state.surfaceColoring, objectId);
  // Named selections stay in the outliner even when they become empty.
  for (const sel of state.selections) sel.members.delete(objectId);
  const deadMeasurements = state.measurements.filter((m) => m.atoms.some((a) => a.objectId === objectId));
  for (const m of deadMeasurements) {
    state.measurements = state.measurements.filter((x) => x.id !== m.id);
    state.overlays = state.overlays.filter((o) => o.id !== m.overlayId);
    state.results = state.results.filter((r) => r.id !== m.resultId);
  }
}

const SIGNATURE_SEEDS = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];

function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Cache keyed by atom-array identity. Coordinate/topology changes replace the
 * atoms array (copy-on-write), so a cached signature stays valid for as long
 * as the array reference is alive; the bonds reference is re-checked because
 * the bond graph can be rebuilt independently of the atoms array.
 */
const signatureCache = new WeakMap<AtomRecord[], { bonds: ReadonlyArray<AtomBond>; signature: string }>();
const NO_BONDS: ReadonlyArray<AtomBond> = [];

/**
 * Deterministic fingerprint of an object's coordinates and covalent topology.
 * Two structures with the same signature produce the same analysis inputs.
 */
export function structureSignature(obj: Pick<DomainObject, 'atoms' | 'bonds'>): string {
  const bonds = obj.bonds ?? NO_BONDS;
  const cached = signatureCache.get(obj.atoms);
  if (cached && cached.bonds === bonds) return cached.signature;
  const atomLines = obj.atoms
    .map((a) =>
      [a.key, a.name, a.elem, a.resn, a.chain, a.resi, a.altloc, a.x, a.y, a.z].join('\t'),
    )
    .sort();
  const bondLines = bonds
    .map((b) => {
      const pair = b.a < b.b ? `${b.a}\t${b.b}` : `${b.b}\t${b.a}`;
      return `${pair}\t${b.order ?? ''}\t${b.aromatic ? 1 : 0}\t${b.kind ?? ''}`;
    })
    .sort();
  const payload = `${atomLines.join('\n')}\n--\n${bondLines.join('\n')}`;
  const signature = SIGNATURE_SEEDS.map((seed) => fnv1a32(payload, seed).toString(16).padStart(8, '0')).join('');
  signatureCache.set(obj.atoms, { bonds, signature });
  return signature;
}

/** Mark an object's coordinates or topology as changed so dependent results go stale. */
export function markStructureChanged(state: DomainState, objectId: string): boolean {
  const obj = findObject(state, objectId);
  if (!obj) return false;
  obj.revision += 1;
  return true;
}

export function statusOfResult(
  result: AnalysisResultInternal,
  state: DomainState,
): AnalysisResultView['status'] {
  for (const objectId of result.provenance.objectIds) {
    const obj = findObject(state, objectId);
    if (!obj) return 'stale';
    const expected = result.provenance.topologyRevisions[objectId];
    if (expected !== undefined && expected !== obj.revision) return 'stale';
    const signature = result.provenance.structureSignatures?.[objectId];
    if (signature !== undefined && signature !== structureSignature(obj)) return 'stale';
  }
  for (const row of result.rows) {
    for (const objectId of row.members.keys()) {
      const obj = findObject(state, objectId);
      if (!obj) return 'stale';
      const expected = result.provenance.topologyRevisions[objectId];
      if (expected !== undefined && expected !== obj.revision) return 'stale';
      const signature = result.provenance.structureSignatures?.[objectId];
      if (signature !== undefined && signature !== structureSignature(obj)) return 'stale';
    }
  }
  return 'ready';
}

/** Deep copy of one row identity (undo snapshots and project files must not share it). */
export function cloneRowIdentity(identity: ResultRowIdentity): ResultRowIdentity {
  return {
    ends: identity.ends.map((end) => ({ ...end })),
    machine: { ...identity.machine },
    ...(identity.missing ? { missing: { ...identity.missing } } : {}),
    ...(identity.incomplete ? { incomplete: [...identity.incomplete] } : {}),
  };
}

/** Deep copy of a result provenance, including the optional snapshot fields. */
export function cloneProvenance(provenance: ResultProvenance): ResultProvenance {
  return {
    ...provenance,
    parameters: { ...provenance.parameters },
    units: [...provenance.units],
    objectIds: [...provenance.objectIds],
    topologyRevisions: { ...provenance.topologyRevisions },
    ...(provenance.structureSignatures
      ? { structureSignatures: { ...provenance.structureSignatures } }
      : {}),
    ...(provenance.inputSelections
      ? {
          inputSelections: provenance.inputSelections.map((selection) => ({
            ...selection,
            atoms: Object.fromEntries(
              Object.entries(selection.atoms).map(([objectId, keys]) => [objectId, [...keys]]),
            ),
          })),
        }
      : {}),
    ...(provenance.inputSources
      ? {
          inputSources: Object.fromEntries(
            Object.entries(provenance.inputSources).map(([objectId, source]) => [
              objectId,
              { ...source },
            ]),
          ),
        }
      : {}),
  };
}

export function makeResult(
  state: DomainState,
  input: {
    tool: string;
    title: string;
    subtitle: string;
    columns: ResultColumn[];
    rows: { values: Record<string, string | number>; members: AtomSelection; identity?: ResultRowIdentity }[];
    warnings?: string[];
    canExportCsv?: boolean;
    canSaveSelection?: boolean;
    canShowSticks?: boolean;
    parameters?: Record<string, string | number | boolean | null>;
    units?: string[];
    algorithm?: string;
    algorithmVersion?: string;
    overlayId?: string;
    idPrefix?: string;
    /** Extra input objects (e.g. reference selection) recorded for staleness detection. */
    inputObjectIds?: string[];
    /** Resolved input selections, snapshotted so the computation can be audited. */
    inputSelections?: ResultInputSelection[];
  },
): AnalysisResultInternal {
  state.counters.result += 1;
  const id = `${input.idPrefix ?? 'res'}-${state.counters.result}`;
  const objectIds = new Set<string>();
  for (const row of input.rows) for (const oid of row.members.keys()) objectIds.add(oid);
  for (const oid of input.inputObjectIds ?? []) {
    if (findObject(state, oid)) objectIds.add(oid);
  }
  const topologyRevisions: Record<string, number> = {};
  const structureSignatures: Record<string, string> = {};
  const inputSources: Record<string, ResultInputSource> = {};
  const sortedIds = [...objectIds].sort();
  for (const oid of sortedIds) {
    const obj = findObject(state, oid);
    if (obj) {
      topologyRevisions[oid] = obj.revision;
      structureSignatures[oid] = structureSignature(obj);
      inputSources[oid] = {
        name: obj.name,
        ...(obj.sourceHash ? { sourceHash: obj.sourceHash } : {}),
        atomCount: obj.atoms.length,
      };
    }
  }
  return {
    id,
    tool: input.tool,
    title: input.title,
    subtitle: input.subtitle,
    columns: input.columns,
    rows: input.rows.map((row, idx) => ({
      id: `r${idx + 1}`,
      values: row.values,
      members: row.members,
      ...(row.identity ? { identity: row.identity } : {}),
    })),
    overlayId: input.overlayId,
    warnings: input.warnings ?? [],
    canExportCsv: input.canExportCsv ?? true,
    canSaveSelection: input.canSaveSelection ?? true,
    canShowSticks: input.canShowSticks ?? true,
    provenance: {
      toolId: input.tool,
      algorithm: input.algorithm ?? 'molstudio-pure',
      algorithmVersion: input.algorithmVersion ?? '1.0.0',
      parameters: input.parameters ?? {},
      units: input.units ?? [],
      objectIds: sortedIds,
      topologyRevisions,
      structureSignatures,
      inputSources,
      ...(input.inputSelections ? { inputSelections: input.inputSelections } : {}),
    },
  };
}

export function addResult(state: DomainState, result: AnalysisResultInternal): void {
  state.results = [...state.results, result];
}

export function nextId(state: DomainState, kind: 'measurement' | 'overlay' | 'selection' | 'scene'): string {
  state.counters[kind] += 1;
  return `${kind}-${state.counters[kind]}`;
}

export function makeOverlay(
  state: DomainState,
  input: {
    label: string;
    kind: OverlayInfo['kind'];
    resultId?: string;
    members: AtomSelection;
    color: string;
    visible?: boolean;
    ligand?: AtomSelection;
    cutoff?: number;
    showLabels?: boolean;
    engine?: 'native' | 'geometric';
  },
): OverlayInternal {
  state.counters.overlay += 1;
  const overlay: OverlayInternal = {
    id: `ov-${state.counters.overlay}`,
    label: input.label,
    kind: input.kind,
    visible: input.visible ?? true,
    resultId: input.resultId,
    members: input.members,
    color: input.color,
    ...(input.ligand ? { ligand: input.ligand } : {}),
    ...(input.cutoff !== undefined ? { cutoff: input.cutoff } : {}),
    ...(input.showLabels !== undefined ? { showLabels: input.showLabels } : {}),
    ...(input.engine ? { engine: input.engine } : {}),
  };
  state.overlays = [...state.overlays, overlay];
  return overlay;
}

export interface ToolStateSpec {
  tool: ToolId;
  supported: boolean;
  reason?: string;
}
export { emptySelection };
export type { AtomSelection, CommandStatus };
