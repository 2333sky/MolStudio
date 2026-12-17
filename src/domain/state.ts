import { COLOR_MAP } from './constants';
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
} from './types';

export const REP_KINDS: RepKind[] = ['cartoon', 'sticks', 'spheres', 'surface', 'lines'];

export interface LigandInstance {
  id: string;
  label: string;
  chain: string;
  resi: string;
  resn: string;
}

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
  /** Runtime-only bond graph (never serialized; project schema stays v1). */
  bonds: ReadonlyArray<AtomBond>;
  chains: string[];
  residueCount: number;
  hasLigand: boolean;
  hasPlddt: boolean;
  ligandInstances: LigandInstance[];
  title?: string;
}

export interface StructureLoadInfo {
  table: AtomTable;
  bonds?: ReadonlyArray<AtomBond>;
  warnings: string[];
  title?: string;
  hasLigand: boolean;
  hasPlddt: boolean;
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

export interface ResultRowInternal {
  id: string;
  values: Record<string, string | number>;
  members: AtomSelection;
}

export interface ResultProvenance {
  toolId: string;
  algorithm: string;
  algorithmVersion: string;
  parameters: Record<string, string | number | boolean | null>;
  units: string[];
  objectIds: string[];
  topologyRevisions: Record<string, number>;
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
}

export interface DomainCounters {
  measurement: number;
  result: number;
  overlay: number;
  selection: number;
}

export interface DomainState {
  objects: DomainObject[];
  selections: NamedSelectionInternal[];
  currentSelection: AtomSelection;
  masks: Map<string, Record<RepKind, Set<string>>>;
  colors: Map<string, Map<string, string>>;
  objectVisible: Map<string, boolean>;
  labels: Map<string, Map<string, string>>;
  measurements: MeasurementInternal[];
  results: AnalysisResultInternal[];
  overlays: OverlayInternal[];
  customColors: Map<string, string>;
  lighting: LightingSettings;
  projectName: string;
  counters: DomainCounters;
  changeCounter: number;
}

export function emptyMaskRecord(): Record<RepKind, Set<string>> {
  return {
    cartoon: new Set(),
    sticks: new Set(),
    spheres: new Set(),
    surface: new Set(),
    lines: new Set(),
  };
}

export function emptyDomain(projectName = 'Untitled'): DomainState {
  return {
    objects: [],
    selections: [],
    currentSelection: emptySelection(),
    masks: new Map(),
    colors: new Map(),
    objectVisible: new Map(),
    labels: new Map(),
    measurements: [],
    results: [],
    overlays: [],
    customColors: new Map(),
    lighting: { preset: 'classic', background: DEFAULT_BACKGROUND },
    projectName,
    counters: { measurement: 0, result: 0, overlay: 0, selection: 0 },
    changeCounter: 0,
  };
}

export function cloneDomain(s: DomainState): DomainState {
  return {
    objects: s.objects.map((o) => ({ ...o })),
    selections: s.selections.map((sel) => ({
      ...sel,
      members: cloneSelection(sel.members),
    })),
    currentSelection: cloneSelection(s.currentSelection),
    masks: new Map(
      [...s.masks].map(([id, rec]) => [
        id,
        {
          cartoon: new Set(rec.cartoon),
          sticks: new Set(rec.sticks),
          spheres: new Set(rec.spheres),
          surface: new Set(rec.surface),
          lines: new Set(rec.lines),
        },
      ]),
    ),
    colors: new Map([...s.colors].map(([id, map]) => [id, new Map(map)])),
    objectVisible: new Map(s.objectVisible),
    labels: new Map([...s.labels].map(([id, map]) => [id, new Map(map)])),
    measurements: s.measurements.map((m) => ({ ...m, atoms: m.atoms.map((a) => ({ ...a })) })),
    results: s.results.map((r) => ({
      ...r,
      columns: r.columns.map((c) => ({ ...c })),
      rows: r.rows.map((row) => ({
        ...row,
        values: { ...row.values },
        members: cloneSelection(row.members),
      })),
      warnings: [...r.warnings],
      provenance: {
        ...r.provenance,
        parameters: { ...r.provenance.parameters },
        units: [...r.provenance.units],
        objectIds: [...r.provenance.objectIds],
        topologyRevisions: { ...r.provenance.topologyRevisions },
      },
    })),
    overlays: s.overlays.map((o) => ({ ...o, members: cloneSelection(o.members) })),
    customColors: new Map(s.customColors),
    lighting: { ...s.lighting },
    projectName: s.projectName,
    counters: { ...s.counters },
    changeCounter: s.changeCounter,
  };
}

export function findObject(state: DomainState, id: string): DomainObject | undefined {
  return state.objects.find((o) => o.id === id);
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
  state.masks.delete(objectId);
  state.colors.delete(objectId);
  state.labels.delete(objectId);
  state.objectVisible.delete(objectId);
  state.currentSelection.delete(objectId);
  // Named selections stay in the outliner even when they become empty.
  for (const sel of state.selections) sel.members.delete(objectId);
  const deadMeasurements = state.measurements.filter((m) => m.atoms.some((a) => a.objectId === objectId));
  for (const m of deadMeasurements) {
    state.measurements = state.measurements.filter((x) => x.id !== m.id);
    state.overlays = state.overlays.filter((o) => o.id !== m.overlayId);
    state.results = state.results.filter((r) => r.id !== m.resultId);
  }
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
  }
  for (const row of result.rows) {
    for (const objectId of row.members.keys()) {
      const obj = findObject(state, objectId);
      if (!obj) return 'stale';
      const expected = result.provenance.topologyRevisions[objectId];
      if (expected !== undefined && expected !== obj.revision) return 'stale';
    }
  }
  return 'ready';
}

export function makeResult(
  state: DomainState,
  input: {
    tool: string;
    title: string;
    subtitle: string;
    columns: ResultColumn[];
    rows: { values: Record<string, string | number>; members: AtomSelection }[];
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
  const sortedIds = [...objectIds].sort();
  for (const oid of sortedIds) {
    const obj = findObject(state, oid);
    if (obj) topologyRevisions[oid] = obj.revision;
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
    },
  };
}

export function addResult(state: DomainState, result: AnalysisResultInternal): void {
  state.results = [...state.results, result];
}

export function nextId(state: DomainState, kind: 'measurement' | 'overlay' | 'selection'): string {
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
