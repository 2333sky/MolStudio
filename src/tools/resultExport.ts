/**
 * Audit export of one analysis result: the display table plus machine columns
 * and a manifest that record what was computed, from which inputs, with which
 * parameters and thresholds.
 *
 * This is an audit trail, not a replay package: source coordinates and commands
 * are not written, so the file cannot recompute the result by itself. What it
 * does give is everything needed to check a result: the resolved input
 * selections, the computation-time snapshot of every input object (name,
 * source hash, atom count, revision, structure signature) next to the current
 * state of that object, both atom ends of every row, the unrounded values, and
 * the reason an optional cell is empty.
 *
 * Layout: leading `# key: value` manifest lines, then one CSV header row and
 * one row per result row. Display columns keep their rounded values; the
 * appended machine columns carry the unrounded numbers and the structured
 * identity of both atom ends (objectId + atom key, never the renamable object
 * name).
 *
 * Tokens and local paths are never written.
 */
import {
  structureSignature,
  type AnalysisResultInternal,
  type DomainObject,
  type ResultRowAtomEnd,
  type ResultRowInternal,
} from '../domain/state';

export const AUDIT_EXPORT_FORMAT = 'molstudio-audit-export/1';

/** "From" end first (ligand / reference), then the partner it was measured to. */
const END_ROLES: ResultRowAtomEnd['role'][] = ['ligand', 'partner', 'reference', 'environment'];
const END_FIELDS: { column: string; pick: (end: ResultRowAtomEnd) => string }[] = [
  { column: 'object_id', pick: (end) => end.objectId },
  { column: 'object_name', pick: (end) => end.objectName },
  { column: 'chain', pick: (end) => end.chain },
  { column: 'resi', pick: (end) => end.resi },
  { column: 'resn', pick: (end) => end.resn },
  { column: 'atom', pick: (end) => end.name },
  { column: 'altloc', pick: (end) => end.altloc },
  { column: 'atom_key', pick: (end) => end.key },
];

export interface AuditExportInput {
  result: AnalysisResultInternal;
  /** Objects currently loaded; used for the `current_*` / status columns. */
  objects: readonly DomainObject[];
  appVersion: string;
}

export interface AuditExportFile {
  filename: string;
  csv: string;
}

function csvEscape(value: string | number | undefined | null): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Manifest values are written verbatim into a file that leaves the machine, so
 * URLs (which may carry tokens) and local paths are redacted. Selection
 * expressions may legally use PyMOL slash paths (`/obj/chain/resi/name`), so
 * callers can opt out of the POSIX path regex while still redacting URLs.
 */
function sanitizeText(value: string, options?: { preserveSlashSelection?: boolean }): string {
  let out = value.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url removed>');
  if (!options?.preserveSlashSelection) {
    out = out.replace(
      /(?:^|\s)(?:[A-Za-z]:\\|\/)[\w./\\-]+/g,
      (match) => `${/^\s/.test(match) ? match[0] : ''}<path removed>`,
    );
  }
  return out.replace(/[\r\n]+/g, ' ').trim();
}

function manifestLine(
  key: string,
  value: string | number | boolean | null | undefined,
  options?: { preserveSlashSelection?: boolean },
): string {
  if (value === undefined || value === null || value === '') return `# ${key}: (not recorded)`;
  return `# ${key}: ${sanitizeText(String(value), options)}`;
}

function slug(value: string): string {
  const out = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return out || 'molstudio';
}

function parameterNumber(
  parameters: Record<string, string | number | boolean | null>,
  key: string,
): number | undefined {
  const value = parameters[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parameterText(
  parameters: Record<string, string | number | boolean | null>,
  key: string,
): string | undefined {
  const value = parameters[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** `recorded` unless the loaded identity was flagged as not satisfying its tool's shape. */
function rowIdentityState(row: ResultRowInternal): 'recorded' | 'incomplete' | 'not_recorded' {
  if (!row.identity) return 'not_recorded';
  return row.identity.incomplete?.length ? 'incomplete' : 'recorded';
}

/**
 * Whether one input object is still the one the result was computed from. A
 * missing object, a bumped revision or a changed structure signature all mean
 * the loaded structure is no longer the computation-time input.
 */
function inputStatus(
  result: AnalysisResultInternal,
  objectId: string,
  obj: DomainObject | undefined,
): 'missing' | 'stale' | 'unchanged' {
  if (!obj) return 'missing';
  const expectedRevision = result.provenance.topologyRevisions[objectId];
  if (expectedRevision !== undefined && expectedRevision !== obj.revision) return 'stale';
  const expectedSignature = result.provenance.structureSignatures?.[objectId];
  if (expectedSignature !== undefined && expectedSignature !== structureSignature(obj)) return 'stale';
  return 'unchanged';
}

/**
 * The display table plus machine columns and manifest for one result.
 *
 * Rows written before row identity was recorded export with empty machine
 * cells and `identity_source=not_recorded`; an identity that does not satisfy
 * its tool's shape exports as `incomplete` with the reasons; a result with no
 * rows exports as `no_rows` — a negative result is a real result.
 */
export function buildAuditCsv(input: AuditExportInput): AuditExportFile {
  const { result, objects, appVersion } = input;
  const parameters = result.provenance.parameters;
  const engine = typeof parameters.engine === 'string' ? parameters.engine : result.provenance.algorithm;
  const cutoffRequested = parameterNumber(parameters, 'cutoffRequested') ?? parameterNumber(parameters, 'cutoff');
  const cutoffEffective = parameterNumber(parameters, 'cutoffEffective');
  const providerCap = parameterNumber(parameters, 'cutoffProviderCap');
  const aggregation = typeof parameters.aggregation === 'string' ? parameters.aggregation : '(not recorded)';

  const roles = END_ROLES.filter((role) =>
    result.rows.some((row) => row.identity?.ends.some((end) => end.role === role)),
  );
  const machineKeys: string[] = [];
  for (const row of result.rows) {
    for (const key of Object.keys(row.identity?.machine ?? {})) {
      if (!machineKeys.includes(key)) machineKeys.push(key);
    }
  }
  const missingKeys: string[] = [];
  for (const row of result.rows) {
    for (const key of Object.keys(row.identity?.missing ?? {})) {
      if (!missingKeys.includes(key)) missingKeys.push(key);
    }
  }
  const hasIncompleteReasons = result.rows.some((row) => (row.identity?.incomplete?.length ?? 0) > 0);

  const states = result.rows.map(rowIdentityState);
  const identitySource =
    result.rows.length === 0
      ? 'no_rows'
      : states.every((state) => state === 'recorded')
        ? 'recorded'
        : states.every((state) => state === 'not_recorded')
          ? 'not_recorded'
          : states.includes('incomplete')
            ? 'incomplete'
            : 'partial';

  // Mirror `statusOfResult`: check both provenance inputs and any object still
  // referenced by a row's members (handles legacy files with partial objectIds).
  const inputStates = result.provenance.objectIds.map((objectId) =>
    inputStatus(result, objectId, objects.find((candidate) => candidate.id === objectId)),
  );
  const extraMemberObjectIds = new Set<string>();
  for (const row of result.rows) {
    for (const objectId of row.members.keys()) {
      if (!result.provenance.objectIds.includes(objectId)) extraMemberObjectIds.add(objectId);
    }
  }
  const extraMemberStates = [...extraMemberObjectIds].map((objectId) =>
    inputStatus(result, objectId, objects.find((candidate) => candidate.id === objectId)),
  );
  const resultStatus =
    inputStates.every((state) => state === 'unchanged') &&
    extraMemberStates.every((state) => state === 'unchanged')
      ? 'ready'
      : 'stale';

  const isPerProviderEngine =
    engine === 'molstar-native' || result.provenance.algorithm === 'molstar-nci' || providerCap !== undefined;
  const effectiveCutoffLineValue = cutoffEffective ?? (isPerProviderEngine ? undefined : cutoffRequested);

  const manifest: string[] = [
    `# format: ${AUDIT_EXPORT_FORMAT}`,
    '# scope: audit trail of one result (inputs, parameters, thresholds, row identities); not a replay package — source coordinates and commands are not exported',
    manifestLine('app_version', appVersion),
    manifestLine('result_id', result.id),
    manifestLine('tool', result.tool),
    manifestLine('title', result.title),
    manifestLine('engine', engine),
    manifestLine('algorithm', result.provenance.algorithm),
    manifestLine('algorithm_version', result.provenance.algorithmVersion),
    manifestLine('units', result.provenance.units.join(' ')),
    manifestLine('result_status', resultStatus),
    manifestLine('cutoff_requested_A', cutoffRequested),
    // Only an engine with one effective cutoff gets this line; a per-provider
    // engine records the cap and its semantics instead.
    manifestLine('cutoff_effective_A', effectiveCutoffLineValue),
    manifestLine('cutoff_provider_cap_A', providerCap),
    manifestLine('cutoff_semantics', parameterText(parameters, 'cutoffSemantics')),
    manifestLine('distance_semantics', parameterText(parameters, 'distanceSemantics')),
    manifestLine('aggregation', aggregation),
    manifestLine('row_count', result.rows.length),
    manifestLine('identity_source', identitySource),
    '# parameters:',
  ];
  for (const [key, value] of Object.entries(parameters)) {
    manifest.push(manifestLine(`parameter.${key}`, value));
  }
  manifest.push('# inputs:');
  manifest.push('# note: input.* is the computation-time snapshot; current_* describes the loaded object now.');
  result.provenance.objectIds.forEach((objectId, index) => {
    const obj = objects.find((candidate) => candidate.id === objectId);
    const snapshot = result.provenance.inputSources?.[objectId];
    manifest.push(manifestLine(`input.${objectId}.name`, snapshot?.name));
    manifest.push(manifestLine(`input.${objectId}.source_hash`, snapshot?.sourceHash));
    manifest.push(manifestLine(`input.${objectId}.atoms`, snapshot?.atomCount));
    manifest.push(manifestLine(`input.${objectId}.revision`, result.provenance.topologyRevisions[objectId]));
    manifest.push(
      manifestLine(`input.${objectId}.structure_signature`, result.provenance.structureSignatures?.[objectId]),
    );
    manifest.push(manifestLine(`input.${objectId}.current_revision`, obj?.revision));
    manifest.push(
      manifestLine(`input.${objectId}.current_structure_signature`, obj ? structureSignature(obj) : undefined),
    );
    manifest.push(manifestLine(`input.${objectId}.status`, inputStates[index]));
  });
  manifest.push('# input_selections:');
  const selections = result.provenance.inputSelections ?? [];
  if (selections.length === 0) manifest.push('# selection: (not recorded)');
  for (const selection of selections) {
    manifest.push(
      manifestLine(`selection.${selection.role}.expression`, selection.expression, {
        preserveSlashSelection: true,
      }),
    );
    const objectIds = Object.keys(selection.atoms).sort();
    const total = objectIds.reduce((sum, objectId) => sum + (selection.atoms[objectId]?.length ?? 0), 0);
    manifest.push(manifestLine(`selection.${selection.role}.atoms`, total));
    for (const objectId of objectIds) {
      const keys = selection.atoms[objectId] ?? [];
      manifest.push(manifestLine(`selection.${selection.role}.object.${objectId}.atoms`, keys.length));
      manifest.push(manifestLine(`selection.${selection.role}.object.${objectId}.keys`, keys.join(' ')));
    }
  }
  manifest.push('# exclusions:');
  manifest.push(
    manifestLine('exclusion.source_coordinates', 'not exported; re-associate inputs by content hash'),
  );
  manifest.push(manifestLine('exclusion.filtered_contacts', parameters.filteredContactsExcluded));
  manifest.push('# warnings:');
  if (result.warnings.length === 0) manifest.push('# warning: (none)');
  for (const warning of result.warnings) manifest.push(manifestLine('warning', warning));
  manifest.push('# note: machine columns carry unrounded values; display columns are rounded for reading.');
  manifest.push(
    '# note: a stale export is an audit trail of the computation as it was, not a statement about the current structure.',
  );

  const displayHeaders = result.columns.map((column) => column.label);
  const machineHeaders = [
    'result_id',
    'row_id',
    'identity_source',
    ...(hasIncompleteReasons ? ['identity_incomplete_reasons'] : []),
    ...roles.flatMap((role) => END_FIELDS.map((field) => `${role}_${field.column}`)),
    ...machineKeys,
    ...missingKeys.map((key) => `${key}_missing_reason`),
  ];
  const header = [...displayHeaders, ...machineHeaders].map(csvEscape).join(',');

  const lines = result.rows.map((row, index) => {
    const cells: (string | number | undefined)[] = result.columns.map((column) => {
      const raw = row.values[column.key];
      return typeof raw === 'string' && column.key === 'object' ? sanitizeText(raw) : raw;
    });
    const ends = row.identity?.ends ?? [];
    cells.push(
      result.id,
      row.id,
      states[index],
      ...(hasIncompleteReasons ? [(row.identity?.incomplete ?? []).join('; ')] : []),
      ...roles.flatMap((role) => {
        const end = ends.find((candidate) => candidate.role === role);
        return END_FIELDS.map((field) => {
          if (!end) return '';
          const value = field.pick(end);
          return field.column === 'object_name' ? sanitizeText(value) : value;
        });
      }),
      ...machineKeys.map((key) => row.identity?.machine[key]),
      ...missingKeys.map((key) => row.identity?.missing?.[key] ?? ''),
    );
    return cells.map(csvEscape).join(',');
  });

  const csv = [...manifest, header, ...lines].join('\r\n');
  return { filename: `${slug(result.title || 'results')}_${result.id}_audit.csv`, csv };
}
