/**
 * Reproducible result export: the display table plus machine columns that let a
 * colleague re-run the same calculation on the same inputs.
 *
 * Layout: leading `# key: value` manifest lines (engine, versions, cutoffs,
 * thresholds, inputs, exclusions, warnings), then one CSV header row and one
 * row per result row. Display columns keep their rounded values; the appended
 * machine columns carry the unrounded numbers and the structured identity of
 * both atom ends (objectId + atom key, never the renamable object name).
 *
 * Source coordinates, tokens and local paths are never written.
 */
import type { AnalysisResultInternal, DomainObject, ResultRowAtomEnd } from '../domain/state';

export const REPRODUCIBLE_EXPORT_FORMAT = 'molstudio-reproducible-export/1';

const END_ROLES: ResultRowAtomEnd['role'][] = ['ligand', 'partner', 'environment'];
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

export interface ReproducibleExportInput {
  result: AnalysisResultInternal;
  /** Objects the result was computed from; used for input hashes and revisions. */
  objects: readonly DomainObject[];
  appVersion: string;
}

export interface ReproducibleExportFile {
  filename: string;
  csv: string;
}

function csvEscape(value: string | number | undefined | null): string {
  const text = value === undefined || value === null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * Manifest values are written verbatim into a file that leaves the machine, so
 * URLs (which may carry tokens) and local paths are redacted.
 */
function sanitizeManifestValue(value: string): string {
  return value
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url removed>')
    .replace(/(?:^|\s)(?:[A-Za-z]:\\|\/)[\w./\\-]+/g, (match) => `${match.startsWith(' ') ? ' ' : ''}<path removed>`)
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function manifestLine(key: string, value: string | number | boolean | null | undefined): string {
  if (value === undefined || value === null || value === '') return `# ${key}: (not recorded)`;
  return `# ${key}: ${sanitizeManifestValue(String(value))}`;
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

/**
 * The display table plus machine columns for one result.
 *
 * Rows written before row identity was recorded export with empty machine
 * cells and `identity_source=not_recorded`, so an old project is never
 * mistaken for a fully reproducible one.
 */
export function buildReproducibleCsv(input: ReproducibleExportInput): ReproducibleExportFile {
  const { result, objects, appVersion } = input;
  const parameters = result.provenance.parameters;
  const engine = typeof parameters.engine === 'string' ? parameters.engine : result.provenance.algorithm;
  const cutoffRequested = parameterNumber(parameters, 'cutoffRequested') ?? parameterNumber(parameters, 'cutoff');
  const cutoffEffective = parameterNumber(parameters, 'cutoffEffective') ?? parameterNumber(parameters, 'cutoff');
  const aggregation = typeof parameters.aggregation === 'string' ? parameters.aggregation : '(not recorded)';

  const roles = END_ROLES.filter((role) => result.rows.some((row) => row.identity?.ends.some((end) => end.role === role)));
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

  const manifest: string[] = [
    `# format: ${REPRODUCIBLE_EXPORT_FORMAT}`,
    manifestLine('app_version', appVersion),
    manifestLine('result_id', result.id),
    manifestLine('tool', result.tool),
    manifestLine('title', result.title),
    manifestLine('engine', engine),
    manifestLine('algorithm', result.provenance.algorithm),
    manifestLine('algorithm_version', result.provenance.algorithmVersion),
    manifestLine('units', result.provenance.units.join(' ')),
    manifestLine('cutoff_requested_A', cutoffRequested),
    manifestLine('cutoff_effective_A', cutoffEffective),
    manifestLine('aggregation', aggregation),
    manifestLine('row_count', result.rows.length),
    '# parameters:',
  ];
  for (const [key, value] of Object.entries(parameters)) {
    manifest.push(manifestLine(`parameter.${key}`, value));
  }
  manifest.push('# inputs:');
  for (const objectId of result.provenance.objectIds) {
    const obj = objects.find((candidate) => candidate.id === objectId);
    manifest.push(manifestLine(`input.${objectId}.name`, obj?.name));
    manifest.push(manifestLine(`input.${objectId}.source_hash`, obj?.sourceHash));
    manifest.push(manifestLine(`input.${objectId}.revision`, obj?.revision));
    manifest.push(
      manifestLine(`input.${objectId}.structure_signature`, result.provenance.structureSignatures?.[objectId]),
    );
    manifest.push(manifestLine(`input.${objectId}.atoms`, obj?.atoms.length));
  }
  manifest.push('# exclusions:');
  manifest.push(
    manifestLine('exclusion.source_coordinates', 'not exported; re-associate inputs by content hash'),
  );
  manifest.push(manifestLine('exclusion.filtered_contacts', parameters.filteredContactsExcluded));
  manifest.push('# warnings:');
  if (result.warnings.length === 0) manifest.push('# warning: (none)');
  for (const warning of result.warnings) manifest.push(manifestLine('warning', warning));
  const identityRecorded = result.rows.length > 0 && result.rows.every((row) => row.identity !== undefined);
  manifest.push(manifestLine('identity_source', identityRecorded ? 'recorded' : 'not_recorded'));
  manifest.push(
    '# note: machine columns carry unrounded values; display columns are rounded for reading.',
  );

  const displayHeaders = result.columns.map((column) => column.label);
  const machineHeaders = [
    'result_id',
    'row_id',
    'identity_source',
    ...roles.flatMap((role) => END_FIELDS.map((field) => `${role}_${field.column}`)),
    ...machineKeys,
    ...missingKeys.map((key) => `${key}_missing_reason`),
  ];
  const header = [...displayHeaders, ...machineHeaders].map(csvEscape).join(',');

  const lines = result.rows.map((row) => {
    const cells: (string | number | undefined)[] = result.columns.map((column) => row.values[column.key]);
    const ends = row.identity?.ends ?? [];
    cells.push(
      result.id,
      row.id,
      row.identity ? 'recorded' : 'not_recorded',
      ...roles.flatMap((role) => {
        const end = ends.find((candidate) => candidate.role === role);
        return END_FIELDS.map((field) => (end ? field.pick(end) : ''));
      }),
      ...machineKeys.map((key) => row.identity?.machine[key]),
      ...missingKeys.map((key) => row.identity?.missing?.[key] ?? ''),
    );
    return cells.map(csvEscape).join(',');
  });

  const csv = [...manifest, header, ...lines].join('\r\n');
  return { filename: `${slug(result.title || 'results')}_${result.id}_reproducible.csv`, csv };
}
