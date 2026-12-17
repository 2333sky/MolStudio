import { APP_VERSION } from '../domain/constants';
import { normalizeBackgroundSetting } from '../domain/lighting';
import {
  type AtomSelection,
} from '../domain/atoms';
import {
  REP_KINDS,
  type AnalysisResultInternal,
  type DomainCounters,
  type DomainObject,
  type DomainState,
  type MeasurementInternal,
  type OverlayInternal,
  type ResultRowInternal,
  type NamedSelectionInternal,
} from '../domain/state';
import type {
  DrawerTab,
  InteractionProfile,
  LightingSettings,
  RepKind,
} from '../domain/types';

export const PROJECT_FORMAT = 'molstudio-project';
export const PROJECT_SCHEMA_VERSION = 1;

export interface SerializedSelectionEntry {
  objectId: string;
  keys: string[];
}

export type SerializedSelection = SerializedSelectionEntry[];

export interface ProjectObjectData {
  id: string;
  name: string;
  format: 'pdb' | 'mmcif' | 'unknown';
  sourceText: string;
  sourceUrl?: string;
  sourceHash?: string;
  revision: number;
  visible: boolean;
  masks: Partial<Record<RepKind, string[]>>;
  colors: Record<string, string>;
  labels: Record<string, string>;
}

export interface ProjectMeasurementData extends MeasurementInternal {}

export interface ProjectResultRowData extends Omit<ResultRowInternal, 'members'> {
  members: SerializedSelection;
}

export interface ProjectResultData extends Omit<AnalysisResultInternal, 'rows'> {
  rows: ProjectResultRowData[];
}

export interface ProjectOverlayData extends Omit<OverlayInternal, 'members'> {
  members: SerializedSelection;
}

export interface ProjectSelectionData extends Omit<NamedSelectionInternal, 'members'> {
  members: SerializedSelection;
}

export interface ProjectFile {
  format: typeof PROJECT_FORMAT;
  schemaVersion: number;
  appVersion: string;
  savedAt: string;
  projectName: string;
  lighting: LightingSettings;
  profile: InteractionProfile;
  camera?: unknown;
  objects: ProjectObjectData[];
  currentSelection: SerializedSelection;
  selections: ProjectSelectionData[];
  measurements: ProjectMeasurementData[];
  results: ProjectResultData[];
  overlays: ProjectOverlayData[];
  customColors: Record<string, string>;
  counters: DomainCounters;
  activeResultId: string | null;
  ui?: {
    drawer?: { open: boolean; tab: DrawerTab };
    rightCollapsed?: boolean;
    sequenceVisible?: boolean;
    activeTool?: string | null;
  };
}

export function selectionToEntries(sel: AtomSelection): SerializedSelection {
  const out: SerializedSelection = [];
  for (const [objectId, keys] of sel) {
    if (keys.size === 0) continue;
    out.push({ objectId, keys: [...keys].sort() });
  }
  out.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
  return out;
}

export function entriesToSelection(entries: SerializedSelection): AtomSelection {
  const sel: AtomSelection = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.objectId !== 'string' || !Array.isArray(entry.keys)) continue;
    const set = new Set<string>();
    for (const key of entry.keys) if (typeof key === 'string') set.add(key);
    if (set.size) sel.set(entry.objectId, set);
  }
  return sel;
}

function resultToData(result: AnalysisResultInternal): ProjectResultData {
  return {
    ...result,
    columns: result.columns.map((c) => ({ ...c })),
    rows: result.rows.map((row) => ({
      id: row.id,
      values: { ...row.values },
      members: selectionToEntries(row.members),
    })),
    warnings: [...result.warnings],
    provenance: {
      ...result.provenance,
      parameters: { ...result.provenance.parameters },
      units: [...result.provenance.units],
      objectIds: [...result.provenance.objectIds],
      topologyRevisions: { ...result.provenance.topologyRevisions },
    },
  };
}

export function serializeProject(
  state: DomainState,
  extras: { profile: InteractionProfile; camera?: unknown; activeResultId?: string | null; ui?: ProjectFile['ui'] },
): ProjectFile {
  const masksByObject = new Map<string, Partial<Record<RepKind, string[]>>>();
  for (const [objectId, rec] of state.masks) {
    const masks: Partial<Record<RepKind, string[]>> = {};
    for (const kind of REP_KINDS) {
      if (rec[kind].size) masks[kind] = [...rec[kind]].sort();
    }
    masksByObject.set(objectId, masks);
  }
  const objects: ProjectObjectData[] = state.objects.map((obj) => {
    const colors: Record<string, string> = {};
    for (const [key, hex] of state.colors.get(obj.id) ?? []) colors[key] = hex;
    const labels: Record<string, string> = {};
    for (const [key, text] of state.labels.get(obj.id) ?? []) labels[key] = text;
    return {
      id: obj.id,
      name: obj.name,
      format: obj.format,
      sourceText: obj.sourceText,
      sourceUrl: obj.sourceUrl,
      sourceHash: obj.sourceHash,
      revision: obj.revision,
      visible: state.objectVisible.get(obj.id) ?? true,
      masks: masksByObject.get(obj.id) ?? {},
      colors,
      labels,
    };
  });
  return {
    format: PROJECT_FORMAT,
    schemaVersion: PROJECT_SCHEMA_VERSION,
    appVersion: APP_VERSION,
    savedAt: new Date().toISOString(),
    projectName: state.projectName,
    lighting: {
      preset: state.lighting.preset,
      background: normalizeBackgroundSetting(state.lighting.background),
    },
    profile: { ...extras.profile },
    camera: extras.camera,
    objects,
    currentSelection: selectionToEntries(state.currentSelection),
    selections: state.selections.map((sel) => ({
      id: sel.id,
      name: sel.name,
      expression: sel.expression,
      source: sel.source,
      highlightEnabled: sel.highlightEnabled,
      members: selectionToEntries(sel.members),
    })),
    measurements: state.measurements.map((m) => ({ ...m, atoms: m.atoms.map((a) => ({ ...a })) })),
    results: state.results.map(resultToData),
    overlays: state.overlays.map((ov) => ({
      id: ov.id,
      label: ov.label,
      kind: ov.kind,
      visible: ov.visible,
      resultId: ov.resultId,
      color: ov.color,
      members: selectionToEntries(ov.members),
    })),
    customColors: Object.fromEntries(state.customColors),
    counters: { ...state.counters },
    activeResultId: extras.activeResultId ?? null,
    ui: extras.ui,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(`Invalid project file: ${message}`);
}

function requireString(rec: Record<string, unknown>, key: string, where: string): string {
  const value = rec[key];
  if (typeof value !== 'string') fail(`${where}.${key} must be a string`);
  return value;
}

function requireNumber(rec: Record<string, unknown>, key: string, where: string): number {
  const value = rec[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${where}.${key} must be a finite number`);
  return value;
}

function requireArray(rec: Record<string, unknown>, key: string, where: string): unknown[] {
  const value = rec[key];
  if (!Array.isArray(value)) fail(`${where}.${key} must be an array`);
  return value;
}

function parseSelectionEntries(value: unknown, where: string): SerializedSelection {
  if (!Array.isArray(value)) fail(`${where} must be an array`);
  const out: SerializedSelection = [];
  for (const entry of value) {
    if (!isRecord(entry)) fail(`${where} entries must be objects`);
    if (typeof entry.objectId !== 'string' || !Array.isArray(entry.keys)) {
      fail(`${where} entries must have objectId: string and keys: string[]`);
    }
    out.push({
      objectId: entry.objectId,
      keys: entry.keys.filter((k): k is string => typeof k === 'string'),
    });
  }
  return out;
}

export function parseProjectJson(text: string): ProjectFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid project file: not valid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!isRecord(raw)) fail('top-level value must be an object');
  if (raw.format !== PROJECT_FORMAT) {
    fail(`format must be '${PROJECT_FORMAT}' (got ${JSON.stringify(raw.format)})`);
  }
  const version = raw.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    fail('schemaVersion must be a positive integer');
  }
  if (version > PROJECT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported project schemaVersion ${version}; this build supports up to ${PROJECT_SCHEMA_VERSION}.`,
    );
  }
  const rawObjects = requireArray(raw, 'objects', 'project');
  const objects: ProjectObjectData[] = rawObjects.map((entry, idx) => {
    const where = `project.objects[${idx}]`;
    if (!isRecord(entry)) fail(`${where} must be an object`);
    const formatRaw = entry.format;
    const format = formatRaw === 'pdb' || formatRaw === 'mmcif' ? formatRaw : 'unknown';
    const masksRaw = entry.masks;
    const masks: Partial<Record<RepKind, string[]>> = {};
    if (masksRaw !== undefined) {
      if (!isRecord(masksRaw)) fail(`${where}.masks must be an object`);
      for (const kind of REP_KINDS) {
        const arr = masksRaw[kind];
        if (arr === undefined) continue;
        if (!Array.isArray(arr) || arr.some((k) => typeof k !== 'string')) {
          fail(`${where}.masks.${kind} must be a string array`);
        }
        masks[kind] = arr as string[];
      }
    }
    const colors: Record<string, string> = {};
    if (entry.colors !== undefined) {
      if (!isRecord(entry.colors)) fail(`${where}.colors must be an object`);
      for (const [k, v] of Object.entries(entry.colors)) {
        if (typeof v !== 'string') fail(`${where}.colors.${k} must be a string`);
        colors[k] = v;
      }
    }
    const labels: Record<string, string> = {};
    if (entry.labels !== undefined) {
      if (!isRecord(entry.labels)) fail(`${where}.labels must be an object`);
      for (const [k, v] of Object.entries(entry.labels)) {
        if (typeof v !== 'string') fail(`${where}.labels.${k} must be a string`);
        labels[k] = v;
      }
    }
    return {
      id: requireString(entry, 'id', where),
      name: requireString(entry, 'name', where),
      format,
      sourceText: requireString(entry, 'sourceText', where),
      sourceUrl: typeof entry.sourceUrl === 'string' ? entry.sourceUrl : undefined,
      sourceHash: typeof entry.sourceHash === 'string' ? entry.sourceHash : undefined,
      revision: typeof entry.revision === 'number' && Number.isFinite(entry.revision) ? entry.revision : 1,
      visible: entry.visible !== false,
      masks,
      colors,
      labels,
    };
  });
  const ids = new Set<string>();
  for (const obj of objects) {
    if (ids.has(obj.id)) fail(`duplicate object id '${obj.id}'`);
    ids.add(obj.id);
  }
  const lightingRaw = isRecord(raw.lighting) ? raw.lighting : {};
  const lighting: LightingSettings = {
    preset: (typeof lightingRaw.preset === 'string' ? lightingRaw.preset : 'classic') as LightingSettings['preset'],
    // Light theme only: legacy or missing 'dark' backgrounds migrate silently to white.
    background: normalizeBackgroundSetting(lightingRaw.background),
  };
  const profileRaw = isRecord(raw.profile) ? raw.profile : {};
  const profile: InteractionProfile = {
    mousePreset: profileRaw.mousePreset === 'pymol' ? 'pymol' : 'modern',
    autoExpandDrawerOnCliUse: profileRaw.autoExpandDrawerOnCliUse !== false,
    showGhostCommandEcho: profileRaw.showGhostCommandEcho !== false,
    enableXRayMeasurePeek: profileRaw.enableXRayMeasurePeek !== false,
  };
  const selections: ProjectSelectionData[] = requireArray(raw, 'selections', 'project').map((entry, idx) => {
    const where = `project.selections[${idx}]`;
    if (!isRecord(entry)) fail(`${where} must be an object`);
    const sourceRaw = entry.source;
    const source =
      sourceRaw === 'mouse' || sourceRaw === 'sequence' || sourceRaw === 'command' || sourceRaw === 'ai' || sourceRaw === 'analysis' || sourceRaw === 'recipe'
        ? sourceRaw
        : 'command';
    return {
      id: requireString(entry, 'id', where),
      name: requireString(entry, 'name', where),
      expression: typeof entry.expression === 'string' ? entry.expression : undefined,
      source,
      highlightEnabled: entry.highlightEnabled === true,
      members: parseSelectionEntries(entry.members, `${where}.members`),
    };
  });
  const measurements: ProjectMeasurementData[] = requireArray(raw, 'measurements', 'project').map((entry, idx) => {
    const where = `project.measurements[${idx}]`;
    if (!isRecord(entry)) fail(`${where} must be an object`);
    const kind = entry.kind;
    if (kind !== 'distance' && kind !== 'angle' && kind !== 'dihedral') fail(`${where}.kind is invalid`);
    const atomsRaw = entry.atoms;
    if (!Array.isArray(atomsRaw)) fail(`${where}.atoms must be an array`);
    return {
      id: requireString(entry, 'id', where),
      name: requireString(entry, 'name', where),
      kind,
      atoms: atomsRaw.map((a, ai) => {
        if (!isRecord(a)) fail(`${where}.atoms[${ai}] must be an object`);
        return {
          objectId: requireString(a, 'objectId', `${where}.atoms[${ai}]`),
          key: requireString(a, 'key', `${where}.atoms[${ai}]`),
          chain: requireString(a, 'chain', `${where}.atoms[${ai}]`),
          resi: requireString(a, 'resi', `${where}.atoms[${ai}]`),
          resn: requireString(a, 'resn', `${where}.atoms[${ai}]`),
          name: requireString(a, 'name', `${where}.atoms[${ai}]`),
        };
      }),
      value: requireNumber(entry, 'value', where),
      unit: requireString(entry, 'unit', where),
      overlayId: requireString(entry, 'overlayId', where),
      resultId: requireString(entry, 'resultId', where),
    };
  });
  const results: ProjectResultData[] = requireArray(raw, 'results', 'project').map((entry, idx) => {
    const where = `project.results[${idx}]`;
    if (!isRecord(entry)) fail(`${where} must be an object`);
    const columnsRaw = entry.columns;
    if (!Array.isArray(columnsRaw)) fail(`${where}.columns must be an array`);
    const columns = columnsRaw.map((c, ci) => {
      if (!isRecord(c)) fail(`${where}.columns[${ci}] must be an object`);
      return {
        key: requireString(c, 'key', `${where}.columns[${ci}]`),
        label: requireString(c, 'label', `${where}.columns[${ci}]`),
        align: c.align === 'right' ? ('right' as const) : c.align === 'left' ? ('left' as const) : undefined,
      };
    });
    const rowsRaw = entry.rows;
    if (!Array.isArray(rowsRaw)) fail(`${where}.rows must be an array`);
    const rows: ProjectResultRowData[] = rowsRaw.map((r, ri) => {
      if (!isRecord(r)) fail(`${where}.rows[${ri}] must be an object`);
      if (!isRecord(r.values)) fail(`${where}.rows[${ri}].values must be an object`);
      const values: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(r.values)) {
        if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) values[k] = v;
        else fail(`${where}.rows[${ri}].values.${k} must be a string or number`);
      }
      return {
        id: requireString(r, 'id', `${where}.rows[${ri}]`),
        values,
        members: parseSelectionEntries(r.members, `${where}.rows[${ri}].members`),
      };
    });
    const warningsRaw = entry.warnings;
    if (warningsRaw !== undefined && (!Array.isArray(warningsRaw) || warningsRaw.some((w) => typeof w !== 'string'))) {
      fail(`${where}.warnings must be a string array`);
    }
    const provRaw = isRecord(entry.provenance) ? entry.provenance : fail(`${where}.provenance must be an object`);
    const parametersRaw = isRecord(provRaw.parameters) ? provRaw.parameters : {};
    const parameters: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(parametersRaw)) {
      if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') parameters[k] = v;
    }
    const revisionsRaw = isRecord(provRaw.topologyRevisions) ? provRaw.topologyRevisions : {};
    const topologyRevisions: Record<string, number> = {};
    for (const [k, v] of Object.entries(revisionsRaw)) if (typeof v === 'number') topologyRevisions[k] = v;
    const toolId = requireString(provRaw, 'toolId', `${where}.provenance`);
    return {
      id: requireString(entry, 'id', where),
      tool: requireString(entry, 'tool', where),
      title: requireString(entry, 'title', where),
      subtitle: typeof entry.subtitle === 'string' ? entry.subtitle : '',
      columns,
      rows,
      overlayId: typeof entry.overlayId === 'string' ? entry.overlayId : undefined,
      warnings: (warningsRaw ?? []) as string[],
      canExportCsv: entry.canExportCsv !== false,
      canSaveSelection: entry.canSaveSelection !== false,
      canShowSticks: entry.canShowSticks !== false,
      provenance: {
        toolId,
        algorithm: typeof provRaw.algorithm === 'string' ? provRaw.algorithm : 'molstudio-pure',
        algorithmVersion: typeof provRaw.algorithmVersion === 'string' ? provRaw.algorithmVersion : '1.0.0',
        parameters,
        units: Array.isArray(provRaw.units) ? provRaw.units.filter((u): u is string => typeof u === 'string') : [],
        objectIds: Array.isArray(provRaw.objectIds) ? provRaw.objectIds.filter((u): u is string => typeof u === 'string') : [],
        topologyRevisions,
      },
    };
  });
  const overlays: ProjectOverlayData[] = requireArray(raw, 'overlays', 'project').map((entry, idx) => {
    const where = `project.overlays[${idx}]`;
    if (!isRecord(entry)) fail(`${where} must be an object`);
    const kind = entry.kind;
    if (kind !== 'measurement' && kind !== 'pocket' && kind !== 'interactions' && kind !== 'selection' && kind !== 'superpose') {
      fail(`${where}.kind is invalid`);
    }
    return {
      id: requireString(entry, 'id', where),
      label: requireString(entry, 'label', where),
      kind,
      visible: entry.visible !== false,
      resultId: typeof entry.resultId === 'string' ? entry.resultId : undefined,
      color: typeof entry.color === 'string' ? entry.color : '#22d3ee',
      members: parseSelectionEntries(entry.members, `${where}.members`),
    };
  });
  const customColorsRaw = isRecord(raw.customColors) ? raw.customColors : {};
  const customColors: Record<string, string> = {};
  for (const [k, v] of Object.entries(customColorsRaw)) if (typeof v === 'string') customColors[k] = v;
  const countersRaw = isRecord(raw.counters) ? raw.counters : {};
  const counters: DomainCounters = {
    measurement: typeof countersRaw.measurement === 'number' ? countersRaw.measurement : 0,
    result: typeof countersRaw.result === 'number' ? countersRaw.result : 0,
    overlay: typeof countersRaw.overlay === 'number' ? countersRaw.overlay : 0,
    selection: typeof countersRaw.selection === 'number' ? countersRaw.selection : 0,
  };
  return {
    format: PROJECT_FORMAT,
    schemaVersion: version,
    appVersion: typeof raw.appVersion === 'string' ? raw.appVersion : APP_VERSION,
    savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : new Date().toISOString(),
    projectName: typeof raw.projectName === 'string' && raw.projectName.trim() ? raw.projectName : 'Untitled',
    lighting,
    profile,
    camera: raw.camera,
    objects,
    currentSelection: parseSelectionEntries(raw.currentSelection ?? [], 'project.currentSelection'),
    selections,
    measurements,
    results,
    overlays,
    customColors,
    counters,
    activeResultId: typeof raw.activeResultId === 'string' ? raw.activeResultId : null,
    ui: isRecord(raw.ui)
      ? {
          drawer: isRecord(raw.ui.drawer)
            ? {
                open: raw.ui.drawer.open === true,
                tab:
                  raw.ui.drawer.tab === 'console' || raw.ui.drawer.tab === 'results' || raw.ui.drawer.tab === 'script'
                    ? raw.ui.drawer.tab
                    : 'console',
              }
            : undefined,
          rightCollapsed: raw.ui.rightCollapsed === true,
          sequenceVisible: raw.ui.sequenceVisible === true,
          activeTool: typeof raw.ui.activeTool === 'string' ? raw.ui.activeTool : null,
        }
      : undefined,
  };
}

function buildMasks(
  file: ProjectFile,
  objectId: string,
  validKeys: Map<string, Set<string>>,
): Record<RepKind, Set<string>> {
  const rec: Record<RepKind, Set<string>> = {
    cartoon: new Set(),
    sticks: new Set(),
    spheres: new Set(),
    surface: new Set(),
    lines: new Set(),
  };
  const data = file.objects.find((o) => o.id === objectId);
  if (!data) return rec;
  const live = validKeys.get(objectId) ?? new Set();
  for (const kind of REP_KINDS) {
    for (const key of data.masks[kind] ?? []) if (live.has(key)) rec[kind].add(key);
  }
  return rec;
}

/**
 * Rebuild domain state from a validated project + freshly parsed objects
 * (keyed by project object id). Dangling selections/members are pruned.
 */
export function buildDomainFromProject(
  file: ProjectFile,
  objects: DomainObject[],
): { state: DomainState; activeResultId: string | null } {
  const objectMap = new Map(objects.map((o) => [o.id, o]));
  const liveKeys = new Map<string, Set<string>>();
  for (const obj of objects) liveKeys.set(obj.id, new Set(obj.byKey.keys()));

  function pruneSelection(sel: AtomSelection): AtomSelection {
    const out: AtomSelection = new Map();
    for (const [oid, keys] of sel) {
      const live = liveKeys.get(oid);
      if (!live) continue;
      const keep = new Set<string>();
      for (const k of keys) if (live.has(k)) keep.add(k);
      if (keep.size) out.set(oid, keep);
    }
    return out;
  }

  const state: DomainState = {
    objects,
    selections: [],
    currentSelection: pruneSelection(entriesToSelection(file.currentSelection)),
    masks: new Map(),
    colors: new Map(),
    objectVisible: new Map(),
    labels: new Map(),
    measurements: [],
    results: [],
    overlays: [],
    customColors: new Map(Object.entries(file.customColors)),
    lighting: {
      preset: file.lighting.preset,
      background: normalizeBackgroundSetting(file.lighting.background),
    },
    projectName: file.projectName,
    counters: { ...file.counters },
    changeCounter: 0,
  };
  for (const data of file.objects) {
    const obj = objectMap.get(data.id);
    if (!obj) continue;
    const live = liveKeys.get(data.id)!;
    state.objectVisible.set(data.id, data.visible);
    const rec = buildMasks(file, data.id, liveKeys);
    const hasAny = REP_KINDS.some((k) => rec[k].size > 0);
    if (hasAny || file.objects.length === 0) state.masks.set(data.id, rec);
    if (Object.keys(data.colors).length) {
      const colors = new Map<string, string>();
      for (const [key, hex] of Object.entries(data.colors)) if (live.has(key)) colors.set(key, hex);
      if (colors.size) state.colors.set(data.id, colors);
    }
    if (Object.keys(data.labels).length) {
      const labels = new Map<string, string>();
      for (const [key, text] of Object.entries(data.labels)) if (live.has(key)) labels.set(key, text);
      if (labels.size) state.labels.set(data.id, labels);
    }
  }
  for (const selData of file.selections) {
    const members = pruneSelection(entriesToSelection(selData.members));
    let total = 0;
    for (const s of members.values()) total += s.size;
    if (total === 0) continue;
    state.selections.push({
      id: selData.id,
      name: selData.name,
      expression: selData.expression,
      source: selData.source,
      members,
      highlightEnabled: selData.highlightEnabled,
    });
  }
  for (const m of file.measurements) {
    if (m.atoms.some((a) => !objectMap.has(a.objectId) || !objectMap.get(a.objectId)!.byKey.has(a.key))) continue;
    state.measurements.push({ ...m, atoms: m.atoms.map((a) => ({ ...a })) });
  }
  for (const ov of file.overlays) {
    const members = pruneSelection(entriesToSelection(ov.members));
    let total = 0;
    for (const s of members.values()) total += s.size;
    if (total === 0) continue;
    state.overlays.push({ ...ov, members });
  }
  for (const r of file.results) {
    state.results.push({
      ...r,
      columns: r.columns.map((c) => ({ ...c })),
      rows: r.rows.map((row) => ({
        id: row.id,
        values: { ...row.values },
        members: pruneSelection(entriesToSelection(row.members)),
      })),
      warnings: [...r.warnings],
      provenance: {
        ...r.provenance,
        parameters: { ...r.provenance.parameters },
        units: [...r.provenance.units],
        objectIds: [...r.provenance.objectIds],
        topologyRevisions: { ...r.provenance.topologyRevisions },
      },
    });
  }
  // Ensure counters are at least as large as existing generated IDs.
  function idMax(prefix: string, ids: string[]): number {
    let max = 0;
    for (const id of ids) {
      const m = new RegExp(`^${prefix}-(\\d+)$`).exec(id);
      if (m) max = Math.max(max, Number.parseInt(m[1], 10));
    }
    return max;
  }
  state.counters.selection = Math.max(
    state.counters.selection,
    idMax('selection', state.selections.map((s) => s.id)),
  );
  state.counters.overlay = Math.max(
    state.counters.overlay,
    idMax('ov', state.overlays.map((o) => o.id)),
  );
  state.counters.measurement = Math.max(
    state.counters.measurement,
    idMax('measurement', state.measurements.map((m) => m.id)),
  );
  state.counters.result = Math.max(
    state.counters.result,
    idMax('res', state.results.map((r) => r.id)),
  );
  const activeResultId =
    file.activeResultId && state.results.some((r) => r.id === file.activeResultId)
      ? file.activeResultId
      : null;
  return { state, activeResultId };
}
