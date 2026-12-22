/**
 * Export of one TMol result, with the provenance that makes it checkable.
 *
 * Both builders are pure: the caller supplies the clock (`exportedAt`) and the
 * snapshot identity, so nothing here invents a source the provider did not
 * report. A field the result does not carry is written as an empty value or
 * left out, never guessed.
 */

import type { TmolJobResult } from './types';

export interface TmolExportProvenance {
  objectName: string;
  objectId?: string | null;
  /** Revision of the object the result was computed for. */
  revision?: number | null;
  jobId?: string | null;
  /** ISO timestamp from the caller; omitted from the file when not given. */
  exportedAt?: string | null;
}

export interface TmolExportFile {
  filename: string;
  mime: string;
  text: string;
}

/** Every source fact a reader needs to reproduce or question the numbers. */
export function provenanceRows(
  result: TmolJobResult,
  provenance: TmolExportProvenance,
): [string, string][] {
  const rows: [string, string][] = [
    ['object', provenance.objectName],
    ['operation', result.operation ?? ''],
    ['score_function', result.scoreFunction],
    ['total_score', result.totalScore === null ? '' : String(result.totalScore)],
    ['device', result.device ?? ''],
    ['seed', result.seed === null || result.seed === undefined ? '' : String(result.seed)],
    ['input_sha256', result.inputSha256 ?? ''],
    ['tmol', result.tmolVersion ?? ''],
    ['torch', result.torchVersion ?? ''],
    ['job_id', provenance.jobId ?? ''],
    ['revision', provenance.revision === null || provenance.revision === undefined ? '' : String(provenance.revision)],
    ['object_id', provenance.objectId ?? ''],
    ['exported_at', provenance.exportedAt ?? ''],
  ];
  return rows;
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function slug(value: string): string {
  const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return cleaned || 'tmol';
}

/**
 * The whole result as JSON, provenance first. Nothing is dropped: an empty
 * list in the file means the provider sent none.
 */
export function buildResultJson(
  result: TmolJobResult,
  provenance: TmolExportProvenance,
): TmolExportFile {
  const payload = {
    provenance: Object.fromEntries(provenanceRows(result, provenance)),
    result,
  };
  return {
    filename: `${slug(provenance.objectName)}_${slug(result.operation ?? 'tmol')}.json`,
    mime: 'application/json;charset=utf-8',
    text: `${JSON.stringify(payload, null, 2)}\n`,
  };
}

/**
 * The per-residue table as CSV. The provenance travels as leading `# ` lines,
 * so a spreadsheet still opens the table and a reader still sees the source.
 */
export function buildResidueCsv(
  result: TmolJobResult,
  provenance: TmolExportProvenance,
): TmolExportFile {
  const header = provenanceRows(result, provenance).map(
    ([key, value]) => `# ${key}: ${value}`,
  );
  const columns = ['chain', 'resi', 'resn', 'score'];
  const lines = [columns.join(',')];
  for (const residue of result.residues) {
    lines.push(
      [residue.chain, residue.resi, residue.resn, String(residue.score)]
        .map(csvCell)
        .join(','),
    );
  }
  return {
    filename: `${slug(provenance.objectName)}_${slug(result.operation ?? 'tmol')}_residues.csv`,
    mime: 'text/csv;charset=utf-8',
    text: `${[...header, ...lines].join('\r\n')}\r\n`,
  };
}
