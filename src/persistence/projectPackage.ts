/**
 * Portable, versioned MolStudio project package (issue #67).
 *
 * A package is a classic ZIP archive (`.molstudio-package.zip`, method 0 store)
 * containing:
 * - `manifest.json` — format/version, per-entry size + CRC32 + SHA-256, field
 *   geometry/dtype/byte-order/units/params metadata, `incomplete` flag and
 *   `missingResources` list (`manifest.json` itself is protected by ZIP CRC32 and
 *   is intentionally not self-listed in `entries`).
 * - `project.json` — exact `ProjectFile` JSON (domain, scenes, surfaceColoring,
 *   fieldReports, structure `sourceText`).
 * - `structures/<objectId>.<pdb|cif>` — verbatim structure source text copies.
 * - `fields/<fieldKey>.bin` + `fields/<fieldKey>.json` — deduplicated by `fieldKey`
 *   raw little-endian Float32 voxel data and metadata sidecars.
 *
 * `inspectProjectPackage` performs ALL archive, digest, dimension, grid and key
 * consistency checks in memory without touching `fieldRepository` or any session
 * state. Registration and atomic project swap are the caller's responsibility
 * only after inspection succeeds.
 */

import { sha256Bytes, sha256Hex } from '../domain/electrostatics/cacheKey';
import {
  validateElectrostaticGrid,
  type ElectrostaticGridV1,
} from '../domain/electrostatics';
import {
  isMlpFieldConsistentWithKey,
  MLP_SCALE_VERSION,
  type MlpField,
} from '../domain/mlpField';
import type { FieldKind } from '../graphics/fields/fieldRepository';
import { gridStorageKey } from '../graphics/electrostatics/sampling';
import { parseProjectJson, type ProjectFile } from './project';
import {
  crc32,
  crc32Hex,
  DEFAULT_ZIP_READ_LIMITS,
  isSafeZipEntryPath,
  readZipArchive,
  writeZipArchive,
  ZipPackageError,
  type ZipReadEntry,
} from './zipPackage';

export const PROJECT_PACKAGE_FORMAT = 'molstudio-package';
export const PROJECT_PACKAGE_VERSION = 1;
export const PROJECT_PACKAGE_EXTENSION = '.molstudio-package.zip';
export const PROJECT_PACKAGE_MIME = 'application/zip';

export const PROJECT_PACKAGE_LIMITS = {
  maxArchiveBytes: DEFAULT_ZIP_READ_LIMITS.maxArchiveBytes,
  maxTotalUncompressedBytes: 512 * 1024 * 1024,
  maxEntryCount: 10_000,
  maxJsonEntryBytes: 64 * 1024 * 1024,
  maxFieldAxis: 1024,
} as const;

export type PackageLimits = {
  maxArchiveBytes: number;
  maxTotalUncompressedBytes: number;
  maxEntryCount: number;
  maxJsonEntryBytes: number;
  maxFieldAxis: number;
};

export type PackageEntryRole = 'project' | 'structure' | 'field-data' | 'field-meta';

export interface PackageEntryIntegrity {
  sha256: string;
  size: number;
  crc32: number;
  role: PackageEntryRole;
}

export interface PackageStructureRecord {
  objectId: string;
  path: string;
}

export interface PackageFieldRecord {
  fieldKey: string;
  kind: FieldKind;
  path: string;
  metaPath: string;
  dtype: 'float32';
  byteOrder: 'little';
  dimensions: [number, number, number];
  origin: [number, number, number];
  spacing: number | [number, number, number];
  units: string;
  coordinateFrame: 'structure-angstrom' | 'session-angstrom';
  params: Record<string, unknown>;
  structureFingerprint?: string;
  targetFingerprint?: string;
  byteLength: number;
  sha256: string;
}

export interface MissingResourceRecord {
  fieldKey: string;
  kind: FieldKind | 'unknown';
  usedBy: string[];
}

export interface ProjectPackageManifest {
  format: typeof PROJECT_PACKAGE_FORMAT;
  version: typeof PROJECT_PACKAGE_VERSION;
  createdAt: string;
  incomplete: boolean;
  projectPath: string;
  structures: PackageStructureRecord[];
  entries: Record<string, PackageEntryIntegrity>;
  fields: PackageFieldRecord[];
  missingResources: MissingResourceRecord[];
}

export interface PackageFieldMetaSidecar {
  version: 1;
  fieldKey: string;
  kind: FieldKind;
  sourceKind?: string;
  structureFingerprint?: string;
  targetFingerprint?: string;
  structureRevision?: string | number;
  /** Full ES grid metadata (every ElectrostaticGridV1 field except `values`). */
  esGrid?: Omit<ElectrostaticGridV1, 'values'>;
  mlp?: { scaleId: 'mlp'; scaleVersion: string };
}

export interface VerifiedPackageField {
  fieldKey: string;
  kind: FieldKind;
  grid?: ElectrostaticGridV1;
  field?: MlpField;
  targetFingerprint?: string;
  structureFingerprint?: string;
  byteLength: number;
}

export interface ProjectPackageInspection {
  manifest: ProjectPackageManifest;
  project: ProjectFile;
  projectText: string;
  fields: VerifiedPackageField[];
  referencedFieldKeys: string[];
  missingResources: MissingResourceRecord[];
}

export type ProjectPackageErrorCode =
  | ZipPackageError['code']
  | 'INVALID_MANIFEST'
  | 'UNSUPPORTED_PACKAGE_VERSION'
  | 'MISSING_ENTRY'
  | 'UNLISTED_ENTRY'
  | 'ENTRY_DIGEST_MISMATCH'
  | 'JSON_TOO_LARGE'
  | 'INVALID_PROJECT'
  | 'STRUCTURE_MISMATCH'
  | 'FIELD_DIMENSION_MISMATCH'
  | 'FIELD_METADATA_MISMATCH'
  | 'FIELD_KEY_MISMATCH'
  | 'INCOMPLETE_PACKAGE';

export class ProjectPackageError extends Error {
  readonly code: ProjectPackageErrorCode;
  readonly resource?: string;
  readonly missingResources?: MissingResourceRecord[];

  constructor(
    code: ProjectPackageErrorCode,
    message: string,
    options: { resource?: string; missingResources?: MissingResourceRecord[]; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ProjectPackageError';
    this.code = code;
    if (options.resource !== undefined) this.resource = options.resource;
    if (options.missingResources !== undefined) this.missingResources = options.missingResources;
  }
}

export interface ResolvedExportField {
  fieldKey: string;
  kind: FieldKind;
  grid?: ElectrostaticGridV1;
  field?: MlpField;
}

export interface FieldUsage {
  fieldKey: string;
  kind: FieldKind | 'unknown';
  usedBy: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVec3(value: unknown, positive = false): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n) && (!positive || n > 0))
  );
}

function isDimensions(value: unknown, maxAxis: number): value is [number, number, number] {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => Number.isSafeInteger(n) && n >= 1 && n <= maxAxis)
  );
}

function inferFieldKind(fieldKey: string, hint?: unknown): FieldKind | 'unknown' {
  if (hint === 'electrostatics') return 'es';
  if (hint === 'es') return 'es';
  if (hint === 'mlp') return 'mlp';
  if (fieldKey.startsWith('mlp:')) return 'mlp';
  if (fieldKey.startsWith('esg:')) return 'es';
  return 'unknown';
}

/**
 * Collect `fieldKey` references from BOTH legacy single-slot `surfaceColoring`
 * and multi-layer `{ kind: 'layers', layers: ... }` shapes at domain root and in
 * every scene, deduplicated by `fieldKey` with all referencing locations.
 */
export function collectFieldUsages(projectLike: unknown): FieldUsage[] {
  const byKey = new Map<string, FieldUsage>();

  const visitColoring = (raw: unknown, where: string): void => {
    if (!isRecord(raw)) return;
    if (raw.kind === 'layers') {
      if (isRecord(raw.layers)) {
        for (const [layerId, layer] of Object.entries(raw.layers)) {
          visitColoring(layer, `${where}.layers[${layerId}]`);
        }
      }
      return;
    }
    if (raw.kind !== 'electrostatics' && raw.kind !== 'hydrophobicity') return;
    if (typeof raw.fieldKey !== 'string' || !raw.fieldKey) return;
    const fieldKey = raw.fieldKey;
    let kind: FieldKind | 'unknown';
    if (raw.kind === 'electrostatics') kind = 'es';
    else if (raw.scaleId === 'mlp') kind = 'mlp';
    else kind = inferFieldKind(fieldKey);
    const existing = byKey.get(fieldKey);
    if (existing) {
      if (!existing.usedBy.includes(where)) existing.usedBy.push(where);
      if (existing.kind === 'unknown' && kind !== 'unknown') existing.kind = kind;
    } else {
      byKey.set(fieldKey, { fieldKey, kind, usedBy: [where] });
    }
  };

  if (isRecord(projectLike)) {
    visitColoring(projectLike.surfaceColoring, 'domain.surfaceColoring');
    if (Array.isArray(projectLike.scenes)) {
      projectLike.scenes.forEach((scene, idx) => {
        if (!isRecord(scene)) return;
        const id = typeof scene.id === 'string' && scene.id ? scene.id : String(idx);
        visitColoring(scene.surfaceColoring, `scenes[${id}].surfaceColoring`);
      });
    }
  }
  return [...byKey.values()];
}

export function collectReferencedFieldKeys(projectLike: unknown): string[] {
  return collectFieldUsages(projectLike).map((u) => u.fieldKey);
}

export function bytesToFloat32Le(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength % 4 !== 0) {
    throw new ProjectPackageError('FIELD_DIMENSION_MISMATCH', `Binary float32 payload byte length ${bytes.byteLength} is not a multiple of 4.`);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const dv = new DataView(copy.buffer);
  const out = new Float32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
  return out;
}

export function float32ToBytesLe(values: ArrayLike<number>): Uint8Array {
  const bytes = new Uint8Array(values.length * 4);
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i < values.length; i++) dv.setFloat32(i * 4, Number(values[i]), true);
  return bytes;
}

function fieldFileStem(fieldKey: string): string {
  if (fieldKey.length <= 200 && /^[A-Za-z0-9:._-]+$/.test(fieldKey) && fieldKey !== '.' && fieldKey !== '..') {
    return fieldKey;
  }
  return `key-${sha256Hex(fieldKey)}`;
}

function structureExtension(format: string, sourceText: string): string {
  if (format === 'mmcif') return 'cif';
  if (format === 'pdb') return 'pdb';
  return /^\s*(data_|loop_)/i.test(sourceText) ? 'cif' : 'pdb';
}

/**
 * Build a deterministic-layout package from serialized `project.json` text,
 * already-resolved fields and an explicit missing-resource list. Deduplicates
 * field payloads by `fieldKey` so multiple scenes/layers share one `.bin`.
 */
export function assembleProjectPackage(input: {
  projectJson: string;
  resolvedFields: readonly ResolvedExportField[];
  missingResources?: readonly MissingResourceRecord[];
  createdAt?: string;
}): { bytes: Uint8Array; manifest: ProjectPackageManifest } {
  let parsedProject: unknown;
  try {
    parsedProject = JSON.parse(input.projectJson);
  } catch (err) {
    throw new ProjectPackageError('INVALID_PROJECT', `Cannot package invalid project JSON: ${String(err)}`);
  }
  if (!isRecord(parsedProject)) {
    throw new ProjectPackageError('INVALID_PROJECT', 'Cannot package non-object project JSON.');
  }
  const rawProject: Record<string, unknown> = parsedProject;

  const encoder = new TextEncoder();
  const usageByKey = new Map(collectFieldUsages(rawProject).map((u) => [u.fieldKey, u]));
  const missingResources: MissingResourceRecord[] = (input.missingResources ?? []).map((m) => ({
    fieldKey: m.fieldKey,
    kind: m.kind,
    usedBy: [...m.usedBy],
  }));

  const entries: Record<string, PackageEntryIntegrity> = {};
  const zipEntries: Array<{ path: string; data: Uint8Array }> = [];
  const addFile = (path: string, data: Uint8Array, role: PackageEntryRole) => {
    entries[path] = { sha256: sha256Bytes(data), size: data.byteLength, crc32: crc32(data), role };
    zipEntries.push({ path, data });
  };

  addFile('project.json', encoder.encode(input.projectJson), 'project');

  const structures: PackageStructureRecord[] = [];
  const objects = Array.isArray(rawProject.objects) ? rawProject.objects : [];
  objects.forEach((obj, idx) => {
    if (!isRecord(obj) || typeof obj.id !== 'string' || typeof obj.sourceText !== 'string') return;
    const ext = structureExtension(typeof obj.format === 'string' ? obj.format : '', obj.sourceText);
    const path = `structures/${encodeURIComponent(obj.id || `object-${idx}`)}.${ext}`;
    structures.push({ objectId: obj.id, path });
    addFile(path, encoder.encode(obj.sourceText), 'structure');
  });

  const fields: PackageFieldRecord[] = [];
  const seenKeys = new Set<string>();
  const resolvedByKey = new Map<string, ResolvedExportField>();
  for (const item of input.resolvedFields) resolvedByKey.set(item.fieldKey, item);

  for (const [fieldKey, usage] of usageByKey) {
    const resolved = resolvedByKey.get(fieldKey);
    if (!resolved || seenKeys.has(fieldKey)) continue;
    seenKeys.add(fieldKey);
    addResolvedField(resolved);
  }

  function addResolvedField(resolved: ResolvedExportField): void {
    const { fieldKey, kind } = resolved;
    const stem = fieldFileStem(fieldKey);
    const binPath = `fields/${stem}.bin`;
    const metaPath = `fields/${stem}.json`;
    let values: ArrayLike<number>;
    let origin: [number, number, number];
    let spacing: number | [number, number, number];
    let dimensions: [number, number, number];
    let units: string;
    let params: Record<string, unknown>;
    let sidecar: PackageFieldMetaSidecar;
    let targetFingerprint: string | undefined;
    let structureFingerprint: string | undefined;

    if (kind === 'es') {
      const grid = resolved.grid;
      if (!grid) {
        throw new ProjectPackageError('FIELD_METADATA_MISMATCH', `ES field '${fieldKey}' has no grid payload.`, { resource: fieldKey });
      }
      values = grid.values;
      origin = [grid.origin[0], grid.origin[1], grid.origin[2]];
      spacing = [grid.spacing[0], grid.spacing[1], grid.spacing[2]];
      dimensions = [grid.dimensions[0], grid.dimensions[1], grid.dimensions[2]];
      units = grid.units;
      structureFingerprint = grid.structureFingerprint;
      const domainTarget = usageTargetFingerprint(rawProject, fieldKey);
      if (domainTarget) targetFingerprint = domainTarget;
      params = { prepParams: grid.prepParams, solver: { name: grid.solver.name, version: grid.solver.version }, solverParameters: grid.solver.parameters };
      const { values: _values, ...esMeta } = grid;
      sidecar = {
        version: 1,
        fieldKey,
        kind,
        sourceKind: typeof grid.provenance?.generator === 'string' ? grid.provenance.generator : undefined,
        structureFingerprint,
        ...(targetFingerprint ? { targetFingerprint } : {}),
        esGrid: esMeta,
      };
    } else {
      const field = resolved.field;
      if (!field) {
        throw new ProjectPackageError('FIELD_METADATA_MISMATCH', `MLP field '${fieldKey}' has no field payload.`, { resource: fieldKey });
      }
      values = field.values;
      origin = [field.origin[0], field.origin[1], field.origin[2]];
      spacing = field.spacing;
      dimensions = [field.dimensions[0], field.dimensions[1], field.dimensions[2]];
      units = 'MLP potential (100 f_i exp(-r))';
      structureFingerprint = findMlpTargetFingerprint(rawProject, fieldKey);
      targetFingerprint = structureFingerprint;
      params = { scaleId: 'mlp', scaleVersion: MLP_SCALE_VERSION };
      sidecar = {
        version: 1,
        fieldKey,
        kind,
        structureFingerprint,
        ...(targetFingerprint ? { targetFingerprint } : {}),
        mlp: { scaleId: 'mlp', scaleVersion: MLP_SCALE_VERSION },
      };
    }

    const binBytes = float32ToBytesLe(values);
    const binSha = sha256Bytes(binBytes);
    const metaBytes = encoder.encode(JSON.stringify(sidecar, null, 2));
    addFile(binPath, binBytes, 'field-data');
    addFile(metaPath, metaBytes, 'field-meta');

    const record: PackageFieldRecord = {
      fieldKey,
      kind,
      path: binPath,
      metaPath,
      dtype: 'float32',
      byteOrder: 'little',
      dimensions,
      origin,
      spacing,
      units,
      coordinateFrame: kind === 'es' ? 'structure-angstrom' : 'session-angstrom',
      params,
      ...(structureFingerprint ? { structureFingerprint } : {}),
      ...(targetFingerprint ? { targetFingerprint } : {}),
      byteLength: binBytes.byteLength,
      sha256: binSha,
    };
    fields.push(record);
  }

  const declaredMissingKeys = new Set(missingResources.map((m) => m.fieldKey));
  const undeclaredMissing = missingFieldUsages(usageByKey, seenKeys).filter(
    (m) => !declaredMissingKeys.has(m.fieldKey),
  );
  const mergedMissing = dedupeMissingResources([...missingResources, ...undeclaredMissing]);

  const manifest: ProjectPackageManifest = {
    format: PROJECT_PACKAGE_FORMAT,
    version: PROJECT_PACKAGE_VERSION,
    createdAt: input.createdAt ?? new Date().toISOString(),
    incomplete: mergedMissing.length > 0,
    projectPath: 'project.json',
    structures,
    entries,
    fields,
    missingResources: mergedMissing,
  };

  const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2));
  const bytes = writeZipArchive([{ path: 'manifest.json', data: manifestBytes }, ...zipEntries]);
  return { bytes, manifest };
}

function missingFieldUsages(
  usageByKey: Map<string, FieldUsage>,
  presentKeys: Set<string>,
): MissingResourceRecord[] {
  const out: MissingResourceRecord[] = [];
  for (const [key, usage] of usageByKey) {
    if (presentKeys.has(key)) continue;
    out.push({ fieldKey: key, kind: usage.kind, usedBy: [...usage.usedBy] });
  }
  return out;
}

function visitColoringsOfField(project: Record<string, unknown>, fieldKey: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const visit = (raw: unknown) => {
    if (!isRecord(raw)) return;
    if (raw.kind === 'layers' && isRecord(raw.layers)) {
      for (const l of Object.values(raw.layers)) visit(l);
      return;
    }
    if (raw.fieldKey === fieldKey) found.push(raw);
  };
  visit(project.surfaceColoring);
  if (Array.isArray(project.scenes)) for (const s of project.scenes) if (isRecord(s)) visit(s.surfaceColoring);
  return found;
}

function usageTargetFingerprint(project: Record<string, unknown>, fieldKey: string): string | undefined {
  for (const c of visitColoringsOfField(project, fieldKey)) {
    if (typeof c.targetFingerprint === 'string' && c.targetFingerprint) return c.targetFingerprint;
  }
  return undefined;
}

function findMlpTargetFingerprint(project: Record<string, unknown>, fieldKey: string): string | undefined {
  return usageTargetFingerprint(project, fieldKey);
}

function dedupeMissingResources(list: readonly MissingResourceRecord[]): MissingResourceRecord[] {
  const byKey = new Map<string, MissingResourceRecord>();
  for (const item of list) {
    const existing = byKey.get(item.fieldKey);
    if (existing) {
      for (const where of item.usedBy) if (!existing.usedBy.includes(where)) existing.usedBy.push(where);
      if (existing.kind === 'unknown' && item.kind !== 'unknown') existing.kind = item.kind;
    } else {
      byKey.set(item.fieldKey, { fieldKey: item.fieldKey, kind: item.kind, usedBy: [...item.usedBy] });
    }
  }
  return [...byKey.values()];
}

function normalizeMissingList(raw: unknown): MissingResourceRecord[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ProjectPackageError('INVALID_MANIFEST', 'manifest.missingResources must be an array.', { resource: 'manifest.json' });
  }
  return raw.map((item, idx) => {
    if (!isRecord(item) || typeof item.fieldKey !== 'string' || !item.fieldKey) {
      throw new ProjectPackageError('INVALID_MANIFEST', `manifest.missingResources[${idx}].fieldKey must be a non-empty string.`, { resource: 'manifest.json' });
    }
    const kind = item.kind === 'es' || item.kind === 'mlp' ? item.kind : 'unknown';
    const usedBy = Array.isArray(item.usedBy) ? item.usedBy.filter((u): u is string => typeof u === 'string') : [];
    return { fieldKey: item.fieldKey, kind, usedBy };
  });
}

function parseFieldRecord(raw: unknown, idx: number, maxAxis: number): PackageFieldRecord {
  const label = `manifest.fields[${idx}]`;
  if (!isRecord(raw)) {
    throw new ProjectPackageError('INVALID_MANIFEST', `${label} must be an object.`, { resource: 'manifest.json' });
  }
  const fieldKey = typeof raw.fieldKey === 'string' && raw.fieldKey ? raw.fieldKey : '';
  if (!fieldKey) {
    throw new ProjectPackageError('INVALID_MANIFEST', `${label}.fieldKey must be a non-empty string.`, { resource: label });
  }
  function fail(msg: string): never {
    throw new ProjectPackageError('INVALID_MANIFEST', `${msg} (field '${fieldKey}', resource '${label}')`, { resource: fieldKey });
  }
  if (raw.kind !== 'es' && raw.kind !== 'mlp') fail(`Field '${fieldKey}' kind must be 'es' or 'mlp'`);
  if (raw.dtype !== 'float32') fail(`Field '${fieldKey}' dtype must be 'float32' (got ${String(raw.dtype)})`);
  if (raw.byteOrder !== 'little') fail(`Field '${fieldKey}' byteOrder must be 'little' (got ${String(raw.byteOrder)})`);
  if (!isDimensions(raw.dimensions, maxAxis)) fail(`Field '${fieldKey}' dimensions must be three integers in 1..${maxAxis}`);
  if (!isVec3(raw.origin)) fail(`Field '${fieldKey}' origin must be three finite numbers`);
  const spacingOk =
    raw.kind === 'es' ? isVec3(raw.spacing, true) : typeof raw.spacing === 'number' && Number.isFinite(raw.spacing) && raw.spacing > 0;
  if (!spacingOk) fail(`Field '${fieldKey}' spacing is invalid for kind '${String(raw.kind)}'`);
  if (typeof raw.path !== 'string' || !isSafeZipEntryPath(raw.path)) fail(`Field '${fieldKey}' binary path is unsafe`);
  if (typeof raw.metaPath !== 'string' || !isSafeZipEntryPath(raw.metaPath)) fail(`Field '${fieldKey}' metadata path is unsafe`);
  if (typeof raw.byteLength !== 'number' || !Number.isSafeInteger(raw.byteLength) || raw.byteLength < 4) fail(`Field '${fieldKey}' byteLength is invalid`);
  if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sha256)) fail(`Field '${fieldKey}' sha256 digest is invalid`);
  if (typeof raw.units !== 'string' || !raw.units) fail(`Field '${fieldKey}' units must be a non-empty string`);
  if (!isRecord(raw.params)) fail(`Field '${fieldKey}' params must be an object`);

  const dims = raw.dimensions as [number, number, number];
  const origin = raw.origin as [number, number, number];
  const kind = raw.kind as FieldKind;
  return {
    fieldKey,
    kind,
    path: raw.path as string,
    metaPath: raw.metaPath as string,
    dtype: 'float32',
    byteOrder: 'little',
    dimensions: [dims[0], dims[1], dims[2]],
    origin: [origin[0], origin[1], origin[2]],
    spacing: kind === 'es' ? [(raw.spacing as number[])[0]!, (raw.spacing as number[])[1]!, (raw.spacing as number[])[2]!] : (raw.spacing as number),
    units: raw.units as string,
    coordinateFrame: raw.coordinateFrame === 'session-angstrom' ? 'session-angstrom' : 'structure-angstrom',
    params: raw.params as Record<string, unknown>,
    ...(typeof raw.structureFingerprint === 'string' ? { structureFingerprint: raw.structureFingerprint } : {}),
    ...(typeof raw.targetFingerprint === 'string' ? { targetFingerprint: raw.targetFingerprint } : {}),
    byteLength: raw.byteLength as number,
    sha256: raw.sha256 as string,
  };
}

function validateFieldGrid(
  rec: PackageFieldRecord,
  sidecar: PackageFieldMetaSidecar,
  values: Float32Array,
): VerifiedPackageField {
  const expectedCount = rec.dimensions[0] * rec.dimensions[1] * rec.dimensions[2];
  if (values.length !== expectedCount) {
    throw new ProjectPackageError(
      'FIELD_DIMENSION_MISMATCH',
      `Field '${rec.fieldKey}' voxel count ${values.length} does not match dimensions ${rec.dimensions.join('x')} (entry '${rec.path}').`,
      { resource: rec.fieldKey },
    );
  }

  if (rec.kind === 'es') {
    if (!sidecar.esGrid || !isRecord(sidecar.esGrid)) {
      throw new ProjectPackageError('FIELD_METADATA_MISMATCH', `ES field '${rec.fieldKey}' metadata sidecar is missing esGrid metadata (entry '${rec.metaPath}').`, { resource: rec.fieldKey });
    }
    const candidate = { ...sidecar.esGrid, values } as ElectrostaticGridV1;
    let grid: ElectrostaticGridV1;
    try {
      grid = validateElectrostaticGrid(candidate);
    } catch (err) {
      throw new ProjectPackageError(
        'FIELD_METADATA_MISMATCH',
        `Electrostatic grid '${rec.fieldKey}' failed validation: ${err instanceof Error ? err.message : String(err)} (entry '${rec.metaPath}').`,
        { resource: rec.fieldKey, cause: err },
      );
    }
    if (
      grid.dimensions[0] !== rec.dimensions[0] ||
      grid.dimensions[1] !== rec.dimensions[1] ||
      grid.dimensions[2] !== rec.dimensions[2] ||
      grid.origin[0] !== rec.origin[0] ||
      grid.origin[1] !== rec.origin[1] ||
      grid.origin[2] !== rec.origin[2] ||
      grid.spacing[0] !== (rec.spacing as number[])[0] ||
      grid.spacing[1] !== (rec.spacing as number[])[1] ||
      grid.spacing[2] !== (rec.spacing as number[])[2] ||
      grid.units !== rec.units
    ) {
      throw new ProjectPackageError(
        'FIELD_DIMENSION_MISMATCH',
        `ES field '${rec.fieldKey}' geometry/units mismatch between manifest and sidecar (entry '${rec.path}').`,
        { resource: rec.fieldKey },
      );
    }
    if (rec.fieldKey.startsWith('esg:') && gridStorageKey(grid) !== rec.fieldKey) {
      throw new ProjectPackageError(
        'FIELD_KEY_MISMATCH',
        `ES field '${rec.fieldKey}' content-addressed key does not match its voxel data (entry '${rec.path}').`,
        { resource: rec.fieldKey },
      );
    }
    return {
      fieldKey: rec.fieldKey,
      kind: 'es',
      grid,
      byteLength: values.byteLength,
      ...(grid.structureFingerprint ? { structureFingerprint: grid.structureFingerprint } : {}),
      ...(rec.targetFingerprint ? { targetFingerprint: rec.targetFingerprint } : {}),
    };
  }

  const field: MlpField = {
    origin: [rec.origin[0], rec.origin[1], rec.origin[2]],
    spacing: rec.spacing as number,
    dimensions: [rec.dimensions[0], rec.dimensions[1], rec.dimensions[2]],
    values,
  };
  if (!isMlpFieldConsistentWithKey(field, rec.fieldKey)) {
    throw new ProjectPackageError(
      'FIELD_KEY_MISMATCH',
      `MLP field '${rec.fieldKey}' geometry or content hash is inconsistent with its fieldKey (entry '${rec.path}').`,
      { resource: rec.fieldKey },
    );
  }
  if (
    sidecar.fieldKey !== rec.fieldKey ||
    (sidecar.mlp !== undefined && sidecar.mlp.scaleId !== 'mlp')
  ) {
    throw new ProjectPackageError(
      'FIELD_METADATA_MISMATCH',
      `MLP field '${rec.fieldKey}' sidecar metadata does not match manifest record (entry '${rec.metaPath}').`,
      { resource: rec.fieldKey },
    );
  }
  return {
    fieldKey: rec.fieldKey,
    kind: 'mlp',
    field,
    byteLength: values.byteLength,
    ...(rec.targetFingerprint ? { targetFingerprint: rec.targetFingerprint } : {}),
    ...(rec.structureFingerprint ? { structureFingerprint: rec.structureFingerprint } : {}),
  };
}

/**
 * Read and verify a package completely in memory. Never registers fields or
 * mutates session state; on any integrity/size/shape defect throws an error
 * naming the specific offending entry/resource.
 */
export async function inspectProjectPackage(
  bytes: Uint8Array,
  options: { limits?: Partial<PackageLimits> } = {},
): Promise<ProjectPackageInspection> {
  const limits: PackageLimits = { ...PROJECT_PACKAGE_LIMITS, ...options.limits };
  const zipEntries = await readZipArchive(bytes, {
    maxArchiveBytes: limits.maxArchiveBytes,
    maxEntries: limits.maxEntryCount,
    maxTotalUncompressedBytes: limits.maxTotalUncompressedBytes,
    maxEntryUncompressedBytes: limits.maxTotalUncompressedBytes,
  });
  const byPath = new Map<string, ZipReadEntry>(zipEntries.map((e) => [e.path, e]));

  const readJsonBytes = (entry: ZipReadEntry, label: string): unknown => {
    if (entry.data.byteLength > limits.maxJsonEntryBytes) {
      throw new ProjectPackageError(
        'JSON_TOO_LARGE',
        `JSON entry '${label}' size ${entry.data.byteLength} exceeds limit of ${limits.maxJsonEntryBytes} bytes.`,
        { resource: label },
      );
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(entry.data));
    } catch (err) {
      throw new ProjectPackageError(
        'INVALID_MANIFEST',
        `Entry '${label}' is not valid UTF-8 JSON: ${err instanceof Error ? err.message : String(err)}`,
        { resource: label, cause: err },
      );
    }
  };

  const manifestEntry = byPath.get('manifest.json');
  if (!manifestEntry) {
    throw new ProjectPackageError('MISSING_ENTRY', 'Package is missing required entry manifest.json.', { resource: 'manifest.json' });
  }
  const manifestRaw = readJsonBytes(manifestEntry, 'manifest.json');
  if (!isRecord(manifestRaw) || manifestRaw.format !== PROJECT_PACKAGE_FORMAT) {
    throw new ProjectPackageError(
      'INVALID_MANIFEST',
      `manifest.json format must be '${PROJECT_PACKAGE_FORMAT}'.`,
      { resource: 'manifest.json' },
    );
  }
  if (manifestRaw.version !== PROJECT_PACKAGE_VERSION) {
    throw new ProjectPackageError(
      'UNSUPPORTED_PACKAGE_VERSION',
      `Unsupported project package version ${String(manifestRaw.version)} in manifest.json (supported: ${PROJECT_PACKAGE_VERSION}).`,
      { resource: 'manifest.json' },
    );
  }
  if (!isRecord(manifestRaw.entries)) {
    throw new ProjectPackageError('INVALID_MANIFEST', 'manifest.json entries must be an object map.', { resource: 'manifest.json' });
  }
  if (!Array.isArray(manifestRaw.fields)) {
    throw new ProjectPackageError('INVALID_MANIFEST', 'manifest.json fields must be an array.', { resource: 'manifest.json' });
  }
  const projectPath = typeof manifestRaw.projectPath === 'string' ? manifestRaw.projectPath : '';
  if (!projectPath || !isSafeZipEntryPath(projectPath)) {
    throw new ProjectPackageError('INVALID_MANIFEST', 'manifest.json projectPath is missing or unsafe.', { resource: 'manifest.json' });
  }
  if (typeof manifestRaw.incomplete !== 'boolean') {
    throw new ProjectPackageError('INVALID_MANIFEST', 'manifest.json incomplete flag must be boolean.', { resource: 'manifest.json' });
  }

  const fields = manifestRaw.fields.map((f, i) => parseFieldRecord(f, i, limits.maxFieldAxis));
  const fieldKeyByEntryPath = new Map<string, string>();
  const seenFieldKeys = new Set<string>();
  for (const rec of fields) {
    if (seenFieldKeys.has(rec.fieldKey)) {
      throw new ProjectPackageError(
        'DUPLICATE_ENTRY',
        `Duplicate field record for '${rec.fieldKey}' in manifest.json.`,
        { resource: rec.fieldKey },
      );
    }
    seenFieldKeys.add(rec.fieldKey);
    fieldKeyByEntryPath.set(rec.path, rec.fieldKey);
    fieldKeyByEntryPath.set(rec.metaPath, rec.fieldKey);
  }

  const namedError = (code: ProjectPackageErrorCode, message: string, path: string): ProjectPackageError => {
    const fk = fieldKeyByEntryPath.get(path);
    return new ProjectPackageError(code, fk ? `${message} (field '${fk}')` : message, { resource: fk ?? path });
  };

  // Verify per-entry size, CRC32 and SHA-256 for all manifest-listed entries.
  const listedPaths = new Set<string>();
  for (const [path, infoRaw] of Object.entries(manifestRaw.entries as Record<string, unknown>)) {
    listedPaths.add(path);
    if (path === 'manifest.json' || !isSafeZipEntryPath(path)) {
      throw namedError('INVALID_MANIFEST', `Invalid entry path '${path}' in manifest.json entries.`, path);
    }
    const entry = byPath.get(path);
    if (!entry) {
      throw namedError('MISSING_ENTRY', `Missing required package entry '${path}' listed in manifest.json.`, path);
    }
    if (!isRecord(infoRaw) || typeof infoRaw.size !== 'number' || typeof infoRaw.crc32 !== 'number' || typeof infoRaw.sha256 !== 'string') {
      throw namedError('INVALID_MANIFEST', `Invalid integrity record for entry '${path}' in manifest.json.`, path);
    }
    if (entry.data.byteLength !== infoRaw.size) {
      throw namedError(
        'ENTRY_DIGEST_MISMATCH',
        `Size mismatch for package entry '${path}': manifest declares ${infoRaw.size} bytes, archive has ${entry.data.byteLength} bytes.`,
        path,
      );
    }
    if ((entry.crc32 >>> 0) !== (infoRaw.crc32 >>> 0)) {
      throw namedError('ENTRY_DIGEST_MISMATCH', `CRC32 mismatch for package entry '${path}'.`, path);
    }
    const sha = sha256Bytes(entry.data);
    if (sha !== infoRaw.sha256) {
      throw namedError(
        'ENTRY_DIGEST_MISMATCH',
        `SHA-256 digest mismatch for package entry '${path}' (expected ${infoRaw.sha256}, got ${sha}).`,
        path,
      );
    }
  }

  // Every non-manifest archive entry must be declared in the manifest (no smuggled payloads).
  for (const entry of zipEntries) {
    if (entry.path === 'manifest.json') continue;
    if (!listedPaths.has(entry.path)) {
      throw new ProjectPackageError(
        'UNLISTED_ENTRY',
        `Package entry '${entry.path}' is not declared in manifest.json.`,
        { resource: entry.path },
      );
    }
  }

  const projectEntry = byPath.get(projectPath);
  if (!projectEntry) {
    throw new ProjectPackageError('MISSING_ENTRY', `Package is missing project file entry '${projectPath}'.`, { resource: projectPath });
  }
  readJsonBytes(projectEntry, projectPath);
  const projectText = new TextDecoder('utf-8').decode(projectEntry.data);
  let project: ProjectFile;
  try {
    project = parseProjectJson(projectText);
  } catch (err) {
    throw new ProjectPackageError(
      'INVALID_PROJECT',
      `Project entry '${projectPath}' is invalid: ${err instanceof Error ? err.message : String(err)}`,
      { resource: projectPath, cause: err },
    );
  }

  // Verify per-structure source files when declared.
  const structureRecordsRaw = manifestRaw.structures;
  if (structureRecordsRaw !== undefined) {
    if (!Array.isArray(structureRecordsRaw)) {
      throw new ProjectPackageError('INVALID_MANIFEST', 'manifest.json structures must be an array.', { resource: 'manifest.json' });
    }
    const decoder = new TextDecoder('utf-8');
    for (let i = 0; i < structureRecordsRaw.length; i++) {
      const rec = structureRecordsRaw[i];
      if (!isRecord(rec) || typeof rec.objectId !== 'string' || typeof rec.path !== 'string') {
        throw new ProjectPackageError('INVALID_MANIFEST', `manifest.json structures[${i}] is invalid.`, { resource: 'manifest.json' });
      }
      const entry = byPath.get(rec.path);
      if (!entry || !listedPaths.has(rec.path)) {
        throw new ProjectPackageError(
          'MISSING_ENTRY',
          `Structure source entry '${rec.path}' for object '${rec.objectId}' is missing from package.`,
          { resource: rec.objectId },
        );
      }
      const text = decoder.decode(entry.data);
      const obj = project.objects.find((o) => o.id === rec.objectId);
      if (!obj || obj.sourceText !== text) {
        throw new ProjectPackageError(
          'STRUCTURE_MISMATCH',
          `Structure source '${rec.path}' does not match project.json sourceText for object '${rec.objectId}'.`,
          { resource: rec.objectId },
        );
      }
    }
  }

  // Verify every field binary + sidecar and reconstruct validated payloads.
  const verifiedFields: VerifiedPackageField[] = [];
  for (const rec of fields) {
    const binEntry = byPath.get(rec.path);
    if (!binEntry || !listedPaths.has(rec.path)) {
      throw new ProjectPackageError(
        'MISSING_ENTRY',
        `Field '${rec.fieldKey}' binary data entry '${rec.path}' is missing from package.`,
        { resource: rec.fieldKey },
      );
    }
    const metaEntry = byPath.get(rec.metaPath);
    if (!metaEntry || !listedPaths.has(rec.metaPath)) {
      throw new ProjectPackageError(
        'MISSING_ENTRY',
        `Field '${rec.fieldKey}' metadata entry '${rec.metaPath}' is missing from package.`,
        { resource: rec.fieldKey },
      );
    }
    if (
      binEntry.data.byteLength !== rec.byteLength ||
      rec.byteLength !== rec.dimensions[0] * rec.dimensions[1] * rec.dimensions[2] * 4
    ) {
      throw new ProjectPackageError(
        'FIELD_DIMENSION_MISMATCH',
        `Field '${rec.fieldKey}' byteLength ${rec.byteLength} / entry size ${binEntry.data.byteLength} does not match dimensions ${rec.dimensions.join('x')} * 4 (entry '${rec.path}').`,
        { resource: rec.fieldKey },
      );
    }
    const binSha = sha256Bytes(binEntry.data);
    if (binSha !== rec.sha256) {
      throw new ProjectPackageError(
        'ENTRY_DIGEST_MISMATCH',
        `Field '${rec.fieldKey}' binary SHA-256 does not match manifest field record (entry '${rec.path}').`,
        { resource: rec.fieldKey },
      );
    }
    const sidecarRaw = readJsonBytes(metaEntry, rec.metaPath);
    if (!isRecord(sidecarRaw)) {
      throw new ProjectPackageError('FIELD_METADATA_MISMATCH', `Field '${rec.fieldKey}' sidecar '${rec.metaPath}' must be a JSON object.`, { resource: rec.fieldKey });
    }
    const sidecar = sidecarRaw as unknown as PackageFieldMetaSidecar;
    if (sidecar.version !== 1 || sidecar.fieldKey !== rec.fieldKey || sidecar.kind !== rec.kind) {
      throw new ProjectPackageError(
        'FIELD_METADATA_MISMATCH',
        `Field '${rec.fieldKey}' sidecar '${rec.metaPath}' header (version/fieldKey/kind) does not match manifest.`,
        { resource: rec.fieldKey },
      );
    }
    const values = bytesToFloat32Le(binEntry.data);
    verifiedFields.push(validateFieldGrid(rec, sidecar, values));
  }

  const rawProjectObj = JSON.parse(projectText) as Record<string, unknown>;
  const referencedFieldKeys = collectReferencedFieldKeys(rawProjectObj);
  const presentSet = new Set(verifiedFields.map((f) => f.fieldKey));
  const manifestMissing = normalizeMissingList(manifestRaw.missingResources);
  const manifestMissingKeys = new Set(manifestMissing.map((m) => m.fieldKey));
  for (const usage of collectFieldUsages(rawProjectObj)) {
    if (!presentSet.has(usage.fieldKey) && !manifestMissingKeys.has(usage.fieldKey)) {
      throw new ProjectPackageError(
        'MISSING_ENTRY',
        `Referenced field resource '${usage.fieldKey}' (${usage.usedBy.join(', ')}) is neither included in package fields nor declared in manifest missingResources.`,
        { resource: usage.fieldKey },
      );
    }
  }
  const missingResources = dedupeMissingResources(manifestMissing.filter((m) => !presentSet.has(m.fieldKey)));

  const manifest: ProjectPackageManifest = {
    format: PROJECT_PACKAGE_FORMAT,
    version: PROJECT_PACKAGE_VERSION,
    createdAt: typeof manifestRaw.createdAt === 'string' ? manifestRaw.createdAt : '',
    incomplete: manifestRaw.incomplete === true,
    projectPath,
    structures: Array.isArray(structureRecordsRaw)
      ? structureRecordsRaw.map((r) => ({ objectId: (r as PackageStructureRecord).objectId, path: (r as PackageStructureRecord).path }))
      : [],
    entries: Object.fromEntries(
      Object.entries(manifestRaw.entries as Record<string, unknown>).map(([p, v]) => {
        const rec = v as PackageEntryIntegrity;
        return [p, { sha256: rec.sha256, size: rec.size, crc32: rec.crc32 >>> 0, role: rec.role }];
      }),
    ),
    fields,
    missingResources,
  };

  return { manifest, project, projectText, fields: verifiedFields, referencedFieldKeys, missingResources };
}

/** CRC32 hex helper re-export for callers inspecting manifests. */
export { crc32Hex };
