import {
  APP_VERSION,
  DEFAULT_FOCUS_INTERACTION_TYPES,
  DEFAULT_STICK_RADIUS,
  clampStickRadius,
  normalizeFocusInteractionTypes,
} from '../domain/constants';
import { normalizeBackgroundSetting } from '../domain/lighting';
import {
  legacyLightingToGraphicsSettings,
  normalizeGraphicsSettings,
  syncGraphicsWithViewSettings,
  type GraphicsSettingsV1,
} from '../domain/graphicsSettings';
import { DEFAULT_CLIPPING, normalizeClipping } from '../domain/clipping';
import { cloneSurfaceColoring, hasSurfaceLayers, normalizeSurfaceColoring, type SurfaceColoringState } from '../domain/surfaceColoring';
import { cloneFieldReports, normalizeFieldReports } from '../domain/electrostatics/report';
import {
  normalizeStoredSuperpose,
  type SuperposeMetadata,
} from '../domain/superpose';
import {
  canonicalSceneGraphics,
  cloneScene,
  type CameraSnapshot,
  type SceneObjectStyle,
  type SceneRecord,
} from '../domain/scenes';
import {
  type AtomSelection,
} from '../domain/atoms';
import {
  REP_KINDS,
  ensureRepColors,
  cloneProvenance,
  cloneRowIdentity,
  type AnalysisResultInternal,
  type DomainCounters,
  type DomainObject,
  type DomainState,
  type MeasurementInternal,
  structureSignature,
  type OverlayInternal,
  type ResultInputSelection,
  type ResultInputSource,
  type ResultRowAtomEnd,
  type ResultRowIdentity,
  type ResultRowInternal,
  type NamedSelectionInternal,
} from '../domain/state';
import type {
  ClippingSettings,
  DrawerTab,
  InteractionProfile,
  LightingSettings,
  RepKind,
  CameraProjectionMode,
} from '../domain/types';

export const PROJECT_FORMAT = 'molstudio-project';
// Schema v1 does not serialize runtime bond topology (`DomainObject.bonds` or
// `DomainState.interObjectBonds`): both are rebuilt from `sourceText` on reopen,
// so inter-object links from `extract` or explicit registration are runtime-only.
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
  /** Structure fingerprint at save time; a mismatch on reopen bumps the object revision. */
  structureHash?: string;
  revision: number;
  visible: boolean;
  masks: Partial<Record<RepKind, string[]>>;
  colors: Record<string, string>;
  labels: Record<string, string>;
  /** Atom-level `<rep>_color` overrides (PyMOL settings), keyed by atom key. */
  repColors?: Partial<Record<RepKind, Record<string, string>>>;
  /** PyMOL's object-level color (`CObject::Color`). */
  objectColor?: string;
  superpose?: SuperposeMetadata;
}

export interface ProjectMeasurementData extends MeasurementInternal {}

export interface ProjectResultRowData extends Omit<ResultRowInternal, 'members'> {
  members: SerializedSelection;
}

export interface ProjectResultData extends Omit<AnalysisResultInternal, 'rows'> {
  rows: ProjectResultRowData[];
}

export interface ProjectOverlayData extends Omit<OverlayInternal, 'members' | 'ligand'> {
  members: SerializedSelection;
  ligand?: SerializedSelection;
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
  graphics?: GraphicsSettingsV1;
  clipping?: ClippingSettings;
  surfaceColoring?: SurfaceColoringState;
  fieldReports?: Record<string, import('../domain/electrostatics/report').ElectrostaticFieldReport>;
  cameraMode?: CameraProjectionMode;
  stickRadius?: number;
  scenes?: SceneRecord[];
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
      ...(row.identity ? { identity: cloneRowIdentity(row.identity) } : {}),
    })),
    warnings: [...result.warnings],
    provenance: cloneProvenance(result.provenance),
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
    const repColors: Partial<Record<RepKind, Record<string, string>>> = {};
    for (const [kind, map] of state.repColors.get(obj.id) ?? []) {
      if (map.size) repColors[kind] = Object.fromEntries(map);
    }
    return {
      id: obj.id,
      name: obj.name,
      format: obj.format,
      sourceText: obj.sourceText,
      sourceUrl: obj.sourceUrl,
      sourceHash: obj.sourceHash,
      structureHash: structureSignature(obj),
      revision: obj.revision,
      visible: state.objectVisible.get(obj.id) ?? true,
      masks: masksByObject.get(obj.id) ?? {},
      colors,
      labels,
      ...(Object.keys(repColors).length ? { repColors } : {}),
      ...(state.objectColors.has(obj.id) ? { objectColor: state.objectColors.get(obj.id) as string } : {}),
      ...(obj.superpose ? { superpose: obj.superpose } : {}),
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
    graphics: syncGraphicsWithViewSettings(state.graphics, state.lighting.background, state.cameraMode),
    clipping: { ...state.clipping },
    ...(state.surfaceColoring && hasSurfaceLayers(state.surfaceColoring)
      ? { surfaceColoring: cloneSurfaceColoring(state.surfaceColoring) }
      : {}),
    ...(state.fieldReports && Object.keys(state.fieldReports).length > 0
      ? { fieldReports: cloneFieldReports(state.fieldReports) }
      : {}),
    cameraMode: state.cameraMode,
    stickRadius: state.stickRadius,
    scenes: state.scenes.map(cloneScene),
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
      ...(ov.ligand ? { ligand: selectionToEntries(ov.ligand) } : {}),
      ...(ov.cutoff !== undefined ? { cutoff: ov.cutoff } : {}),
      ...(ov.showLabels !== undefined ? { showLabels: ov.showLabels } : {}),
      ...(ov.engine ? { engine: ov.engine } : {}),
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

/** Parse an optional `<rep>_color` override map (rep kind → atom key → hex). */
function parseRepColors(
  raw: unknown,
  where: string,
): Partial<Record<RepKind, Record<string, string>>> | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) fail(`${where} must be an object`);
  const out: Partial<Record<RepKind, Record<string, string>>> = {};
  for (const kind of REP_KINDS) {
    const mapRaw = raw[kind];
    if (mapRaw === undefined) continue;
    if (!isRecord(mapRaw)) fail(`${where}.${kind} must be an object`);
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(mapRaw)) {
      if (typeof value !== 'string') fail(`${where}.${kind}.${key} must be a string`);
      map[key] = value;
    }
    out[kind] = map;
  }
  return out;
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

/**
 * Endpoints every tool's row identity must carry to be a complete audit
 * record. A project written before an endpoint existed still opens; the row is
 * flagged `incomplete` so the export says so instead of claiming `recorded`.
 */
const REQUIRED_ROLES: Record<string, ResultRowAtomEnd['role'][]> = {
  pocket: ['reference', 'environment'],
  interactions: ['ligand', 'partner'],
};

const IDENTITY_ROLES = new Set<string>(['ligand', 'partner', 'environment', 'reference']);

/**
 * Row identity is additive provenance: results saved before it existed simply
 * have none, and a structurally malformed value is dropped instead of blocking
 * the project from opening (the export then says the source was not recorded).
 * A value that parses but does not satisfy its tool's shape — a missing
 * endpoint, a repeated role, a distance that is not a finite non-negative
 * number — is kept and flagged `incomplete` with the reasons.
 */
function parseRowIdentity(value: unknown, tool: string): { identity: ResultRowIdentity } | undefined {
  if (!isRecord(value) || !Array.isArray(value.ends)) return undefined;
  const ends: ResultRowAtomEnd[] = [];
  const incomplete: string[] = [];
  const seenRoles = new Set<string>();
  for (const end of value.ends) {
    if (!isRecord(end)) return undefined;
    if (typeof end.role !== 'string' || !IDENTITY_ROLES.has(end.role)) return undefined;
    const fields = ['objectId', 'objectName', 'key', 'chain', 'resi', 'resn', 'name', 'altloc'] as const;
    if (fields.some((field) => typeof end[field] !== 'string')) return undefined;
    if (!end.objectId || !end.key || !end.name) {
      incomplete.push(`empty required endpoint field on role: ${end.role}`);
    }
    if (seenRoles.has(end.role)) {
      incomplete.push(`repeated endpoint role: ${end.role}`);
    }
    seenRoles.add(end.role);
    ends.push({
      role: end.role as ResultRowAtomEnd['role'],
      objectId: end.objectId as string,
      objectName: end.objectName as string,
      key: end.key as string,
      chain: end.chain as string,
      resi: end.resi as string,
      resn: end.resn as string,
      name: end.name as string,
      altloc: end.altloc as string,
    });
  }
  for (const role of REQUIRED_ROLES[tool] ?? []) {
    if (!seenRoles.has(role)) incomplete.push(`missing endpoint: ${role}`);
  }
  const machine: Record<string, number | string> = {};
  let rawDistance: unknown;
  if (isRecord(value.machine)) {
    for (const [k, v] of Object.entries(value.machine)) {
      if (k === 'distance_A') rawDistance = v;
      if (typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))) machine[k] = v;
    }
  }
  if (rawDistance === undefined) {
    incomplete.push('missing machine value: distance_A');
  } else if (typeof rawDistance !== 'number' || !Number.isFinite(rawDistance) || rawDistance < 0) {
    // The value itself is dropped (it is not a distance); the row says why.
    delete machine.distance_A;
    incomplete.push('machine value distance_A is not a finite non-negative number');
  }
  const missing: Record<string, string> = {};
  if (isRecord(value.missing)) {
    for (const [k, v] of Object.entries(value.missing)) {
      if (typeof v === 'string') missing[k] = v;
    }
  }
  return {
    identity: {
      ends,
      machine,
      ...(Object.keys(missing).length ? { missing } : {}),
      ...(incomplete.length ? { incomplete } : {}),
    },
  };
}

/**
 * Resolved input selections of a result. Optional provenance: a file without
 * it (or with an unusable value) simply records no selection snapshot.
 */
function parseInputSelections(raw: unknown): ResultInputSelection[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ResultInputSelection[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (entry.role !== 'reference' && entry.role !== 'ligand') continue;
    if (!isRecord(entry.atoms)) continue;
    const atoms: Record<string, string[]> = {};
    for (const [objectId, keys] of Object.entries(entry.atoms)) {
      if (!Array.isArray(keys)) continue;
      const list = keys.filter((key): key is string => typeof key === 'string');
      if (list.length > 0) atoms[objectId] = list;
    }
    out.push({
      role: entry.role,
      ...(typeof entry.expression === 'string' ? { expression: entry.expression } : {}),
      atoms,
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Computation-time source metadata of each input object. Optional provenance. */
function parseInputSources(raw: unknown): Record<string, ResultInputSource> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, ResultInputSource> = {};
  for (const [objectId, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue;
    if (typeof value.name !== 'string') continue;
    if (typeof value.atomCount !== 'number' || !Number.isFinite(value.atomCount)) continue;
    out[objectId] = {
      name: value.name,
      ...(typeof value.sourceHash === 'string' ? { sourceHash: value.sourceHash } : {}),
      atomCount: value.atomCount,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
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

function parseClippingValue(raw: unknown, where: string): ClippingSettings {
  if (raw === undefined) return { ...DEFAULT_CLIPPING };
  if (!isRecord(raw)) fail(`${where} must be an object`);
  const mode = raw.mode;
  if (mode !== 'near' && mode !== 'far' && mode !== 'slab') fail(`${where}.mode must be near|far|slab`);
  const near = raw.near;
  const far = raw.far;
  if (typeof near !== 'number' || !Number.isFinite(near)) fail(`${where}.near must be a finite number`);
  if (typeof far !== 'number' || !Number.isFinite(far)) fail(`${where}.far must be a finite number`);
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') fail(`${where}.enabled must be a boolean`);
  if (raw.nearActive !== undefined && typeof raw.nearActive !== 'boolean') fail(`${where}.nearActive must be a boolean`);
  if (raw.farActive !== undefined && typeof raw.farActive !== 'boolean') fail(`${where}.farActive must be a boolean`);
  return normalizeClipping({
    enabled: raw.enabled === true,
    mode,
    near,
    far,
    ...(raw.nearActive !== undefined || raw.farActive !== undefined
      ? { nearActive: raw.nearActive === true, farActive: raw.farActive === true }
      : {}),
  });
}

function parseCameraSnapshotValue(raw: unknown, where: string): CameraSnapshot | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) fail(`${where} must be an object or null`);
  const vec = (value: unknown, name: string): [number, number, number] => {
    if (!Array.isArray(value) || value.length !== 3 || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) {
      fail(`${where}.${name} must be a 3-number vector`);
    }
    return [value[0] as number, value[1] as number, value[2] as number];
  };
  const mode = raw.mode === 'orthographic' ? 'orthographic' : raw.mode === 'perspective' ? 'perspective' : null;
  if (!mode) fail(`${where}.mode must be perspective|orthographic`);
  const num = (name: string): number => {
    const value = raw[name];
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${where}.${name} must be a finite number`);
    return value;
  };
  if (typeof raw.clipFar !== 'boolean') fail(`${where}.clipFar must be a boolean`);
  return {
    mode,
    position: vec(raw.position, 'position'),
    target: vec(raw.target, 'target'),
    up: vec(raw.up, 'up'),
    fov: num('fov'),
    radius: num('radius'),
    radiusMax: num('radiusMax'),
    fog: typeof raw.fog === 'number' && Number.isFinite(raw.fog) ? raw.fog : 50,
    clipFar: raw.clipFar,
    minNear: num('minNear'),
    minFar: num('minFar'),
  };
}

function parseScenesValue(raw: unknown): SceneRecord[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) fail('project.scenes must be an array');
  const ids = new Set<string>();
  return raw.map((entry, idx) => {
    const where = `project.scenes[${idx}]`;
    if (!isRecord(entry)) fail(`${where} must be an object`);
    const id = requireString(entry, 'id', where);
    if (ids.has(id)) fail(`${where}.id '${id}' is duplicated`);
    ids.add(id);
    const name = requireString(entry, 'name', where);
    const createdAt = typeof entry.createdAt === 'string' ? entry.createdAt : new Date(0).toISOString();
    const camera = parseCameraSnapshotValue(entry.camera, `${where}.camera`);
    const cameraMode = entry.cameraMode === 'orthographic' ? 'orthographic' : 'perspective';
    const clipping = parseClippingValue(entry.clipping, `${where}.clipping`);
    const stickRadius =
      typeof entry.stickRadius === 'number' && Number.isFinite(entry.stickRadius)
        ? clampStickRadius(entry.stickRadius)
        : DEFAULT_STICK_RADIUS;
    if (!isRecord(entry.lighting)) fail(`${where}.lighting must be an object`);
    const lighting: LightingSettings = {
      preset: (typeof entry.lighting.preset === 'string' ? entry.lighting.preset : 'classic') as LightingSettings['preset'],
      background: normalizeBackgroundSetting(entry.lighting.background),
    };
    if (!isRecord(entry.objects)) fail(`${where}.objects must be an object`);
    const objects: Record<string, SceneObjectStyle> = {};
    for (const [objectId, styleRaw] of Object.entries(entry.objects)) {
      if (!isRecord(styleRaw)) fail(`${where}.objects.${objectId} must be an object`);
      const masks = Object.fromEntries(
        REP_KINDS.map((kind) => [kind, [] as string[]]),
      ) as Record<RepKind, string[]>;
      if (styleRaw.masks !== undefined) {
        if (!isRecord(styleRaw.masks)) fail(`${where}.objects.${objectId}.masks must be an object`);
        for (const kind of REP_KINDS) {
          const arr = styleRaw.masks[kind];
          if (arr === undefined) continue;
          if (!Array.isArray(arr) || arr.some((k) => typeof k !== 'string')) {
            fail(`${where}.objects.${objectId}.masks.${kind} must be a string array`);
          }
          masks[kind] = [...(arr as string[])];
        }
      }
      const colors: Record<string, string> = {};
      if (isRecord(styleRaw.colors)) {
        for (const [k, v] of Object.entries(styleRaw.colors)) if (typeof v === 'string') colors[k] = v;
      }
      const labels: Record<string, string> = {};
      if (isRecord(styleRaw.labels)) {
        for (const [k, v] of Object.entries(styleRaw.labels)) if (typeof v === 'string') labels[k] = v;
      }
      const repColors = parseRepColors(styleRaw.repColors, `${where}.objects.${objectId}.repColors`);
      objects[objectId] = {
        visible: styleRaw.visible !== false,
        masks,
        colors,
        labels,
        ...(repColors ? { repColors } : {}),
        ...(typeof styleRaw.objectColor === 'string' ? { objectColor: styleRaw.objectColor } : {}),
      };
    }
    const graphics = canonicalSceneGraphics(entry.graphics, lighting, cameraMode);
    return {
      id,
      name,
      createdAt,
      camera,
      cameraMode,
      clipping,
      stickRadius,
      lighting,
      graphics,
      objects,
      ...(entry.surfaceColoring !== undefined ? { surfaceColoring: normalizeSurfaceColoring(entry.surfaceColoring) } : {}),
    };
  });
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
    const repColors = parseRepColors(entry.repColors, `${where}.repColors`);
    return {
      id: requireString(entry, 'id', where),
      name: requireString(entry, 'name', where),
      format,
      sourceText: requireString(entry, 'sourceText', where),
      sourceUrl: typeof entry.sourceUrl === 'string' ? entry.sourceUrl : undefined,
      sourceHash: typeof entry.sourceHash === 'string' ? entry.sourceHash : undefined,
      structureHash: typeof entry.structureHash === 'string' ? entry.structureHash : undefined,
      revision: typeof entry.revision === 'number' && Number.isFinite(entry.revision) ? entry.revision : 1,
      visible: entry.visible !== false,
      masks,
      colors,
      labels,
      ...(repColors ? { repColors } : {}),
      ...(typeof entry.objectColor === 'string' ? { objectColor: entry.objectColor } : {}),
      ...(entry.superpose !== undefined
        ? (() => {
            const superpose = normalizeStoredSuperpose(entry.superpose);
            if (!superpose) fail(`${where}.superpose is malformed`);
            return { superpose };
          })()
        : {}),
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
    focusInteractionTypes: Array.isArray(profileRaw.focusInteractionTypes)
      ? normalizeFocusInteractionTypes(profileRaw.focusInteractionTypes)
      : [...DEFAULT_FOCUS_INTERACTION_TYPES],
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
    const tool = requireString(entry, 'tool', where);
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
        ...(parseRowIdentity(r.identity, tool) ?? {}),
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
    const inputSelections = parseInputSelections(provRaw.inputSelections);
    const inputSources = parseInputSources(provRaw.inputSources);
    return {
      id: requireString(entry, 'id', where),
      tool,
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
        ...(isRecord(provRaw.structureSignatures)
          ? {
              structureSignatures: Object.fromEntries(
                Object.entries(provRaw.structureSignatures).filter(
                  (entry): entry is [string, string] => typeof entry[1] === 'string',
                ),
              ),
            }
          : {}),
        ...(inputSelections ? { inputSelections } : {}),
        ...(inputSources ? { inputSources } : {}),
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
      ...(entry.ligand !== undefined
        ? { ligand: parseSelectionEntries(entry.ligand, `${where}.ligand`) }
        : {}),
      ...(typeof entry.cutoff === 'number' ? { cutoff: entry.cutoff } : {}),
      ...(typeof entry.showLabels === 'boolean' ? { showLabels: entry.showLabels } : {}),
      ...(entry.engine === 'native' || entry.engine === 'geometric' ? { engine: entry.engine } : {}),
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
    scene: typeof countersRaw.scene === 'number' && Number.isFinite(countersRaw.scene) ? countersRaw.scene : 0,
  };
  return {
    format: PROJECT_FORMAT,
    schemaVersion: version,
    appVersion: typeof raw.appVersion === 'string' ? raw.appVersion : APP_VERSION,
    savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : new Date().toISOString(),
    projectName: typeof raw.projectName === 'string' && raw.projectName.trim() ? raw.projectName : 'Untitled',
    lighting,
    graphics: syncGraphicsWithViewSettings(
      raw.graphics !== undefined
        ? normalizeGraphicsSettings(raw.graphics)
        : legacyLightingToGraphicsSettings(lighting),
      lighting.background,
      raw.cameraMode === 'orthographic' ? 'orthographic' : 'perspective',
    ),
    clipping: parseClippingValue(raw.clipping, 'project.clipping'),
    ...(raw.surfaceColoring !== undefined ? { surfaceColoring: normalizeSurfaceColoring(raw.surfaceColoring) } : {}),
    ...(raw.fieldReports !== undefined ? { fieldReports: normalizeFieldReports(raw.fieldReports) } : {}),
    cameraMode: raw.cameraMode === 'orthographic' ? 'orthographic' : 'perspective',
    stickRadius:
      typeof raw.stickRadius === 'number' && Number.isFinite(raw.stickRadius)
        ? clampStickRadius(raw.stickRadius)
        : DEFAULT_STICK_RADIUS,
    scenes: parseScenesValue(raw.scenes),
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
          sequenceVisible: raw.ui.sequenceVisible !== false,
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
  const rec = Object.fromEntries(
    REP_KINDS.map((kind) => [kind, new Set<string>()]),
  ) as Record<RepKind, Set<string>>;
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
  for (const data of file.objects) {
    if (!data.superpose) continue;
    const obj = objects.find((o) => o.id === data.id);
    if (!obj) continue;
    // Project files store the original sourceText plus the superpose metadata;
    // rebuild the fitted mesh coordinates by applying the persisted rigid transform.
    const transform = data.superpose.transform;
    obj.atoms = obj.atoms.map((atom) => {
      const r = transform.rotation;
      const t = transform.translation;
      return {
        ...atom,
        x: r[0] * atom.x + r[1] * atom.y + r[2] * atom.z + t[0],
        y: r[3] * atom.x + r[4] * atom.y + r[5] * atom.z + t[1],
        z: r[6] * atom.x + r[7] * atom.y + r[8] * atom.z + t[2],
      };
    });
    obj.byKey = new Map(obj.atoms.map((a) => [a.key, a]));
    obj.superpose = data.superpose;
  }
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
    repColors: new Map(),
    objectColors: new Map(),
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
    graphics: syncGraphicsWithViewSettings(
      file.graphics !== undefined
        ? normalizeGraphicsSettings(file.graphics)
        : legacyLightingToGraphicsSettings(file.lighting),
      file.lighting.background,
      file.cameraMode === 'orthographic' ? 'orthographic' : 'perspective',
    ),
    clipping: normalizeClipping(file.clipping ?? DEFAULT_CLIPPING),
    surfaceColoring: normalizeSurfaceColoring(file.surfaceColoring),
    fieldReports: normalizeFieldReports(file.fieldReports),
    cameraMode: file.cameraMode === 'orthographic' ? 'orthographic' : 'perspective',
    stickRadius: typeof file.stickRadius === 'number' ? file.stickRadius : DEFAULT_STICK_RADIUS,
    scenes: [],
    projectName: file.projectName,
    counters: { ...file.counters },
    changeCounter: 0,
  };
  for (const data of file.objects) {
    const obj = objectMap.get(data.id);
    if (!obj) continue;
    // A saved structure fingerprint that no longer matches the loaded source means
    // the coordinates/topology changed since the project was saved: bump the
    // revision so analysis results recorded against the old structure go stale.
    if (data.structureHash !== undefined && data.structureHash !== structureSignature(obj)) {
      obj.revision += 1;
    }
    const live = liveKeys.get(data.id)!;
    state.objectVisible.set(data.id, data.visible);
    const rec = buildMasks(file, data.id, liveKeys);
    const hasAny = REP_KINDS.some((k) => rec[k].size > 0);
    if (hasAny || file.objects.length === 0) state.masks.set(data.id, rec);
    if (data.objectColor) state.objectColors.set(data.id, data.objectColor);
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
    for (const kind of REP_KINDS) {
      const overrides = data.repColors?.[kind];
      if (!overrides) continue;
      const entries = Object.entries(overrides).filter(([key]) => live.has(key));
      if (!entries.length) continue;
      const map = ensureRepColors(state, data.id, kind);
      for (const [key, hex] of entries) map.set(key, hex);
    }
  }
  for (const scene of file.scenes ?? []) {
    const objectsStyle: Record<string, SceneObjectStyle> = {};
    for (const [objectId, style] of Object.entries(scene.objects)) {
      const live = liveKeys.get(objectId);
      if (!live) continue;
      const masks = {} as Record<RepKind, string[]>;
      for (const kind of REP_KINDS) {
        masks[kind] = (style.masks[kind] ?? []).filter((key) => live.has(key));
      }
      const colors: Record<string, string> = {};
      for (const [key, value] of Object.entries(style.colors)) if (live.has(key)) colors[key] = value;
      const labels: Record<string, string> = {};
      for (const [key, value] of Object.entries(style.labels)) if (live.has(key)) labels[key] = value;
      const repColors: Partial<Record<RepKind, Record<string, string>>> = {};
      for (const kind of REP_KINDS) {
        const overrides = style.repColors?.[kind];
        if (!overrides) continue;
        const entries = Object.entries(overrides).filter(([key]) => live.has(key));
        if (entries.length) repColors[kind] = Object.fromEntries(entries);
      }
      objectsStyle[objectId] = {
        visible: style.visible,
        masks,
        colors,
        labels,
        ...(Object.keys(repColors).length ? { repColors } : {}),
        ...(style.objectColor ? { objectColor: style.objectColor } : {}),
      };
    }
    state.scenes.push(
      cloneScene({
        ...scene,
        clipping: normalizeClipping(scene.clipping),
        objects: objectsStyle,
      }),
    );
  }
  for (const selData of file.selections) {
    // Named selections keep their row even when they have zero members.
    const members = pruneSelection(entriesToSelection(selData.members));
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
    const { ligand: ligandData, ...rest } = ov;
    const ligand = ligandData ? pruneSelection(entriesToSelection(ligandData)) : undefined;
    state.overlays.push({ ...rest, members, ...(ligand ? { ligand } : {}) });
  }
  for (const r of file.results) {
    state.results.push({
      ...r,
      columns: r.columns.map((c) => ({ ...c })),
      rows: r.rows.map((row) => ({
        id: row.id,
        values: { ...row.values },
        members: pruneSelection(entriesToSelection(row.members)),
        ...(row.identity ? { identity: cloneRowIdentity(row.identity) } : {}),
      })),
      warnings: [...r.warnings],
      provenance: cloneProvenance(r.provenance),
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
