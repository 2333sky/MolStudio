/**
 * Versioned electrostatic field provenance & structure-preparation report types
 * and pure helpers (issue #69).
 *
 * - Solver reports are produced by `services/electrostatics/report.py` and travel
 *   inside `grid.provenance.report` (and job snapshot `report`) on BOTH the
 *   `values.f32` binary path and the `/dx` OpenDX text fallback.
 * - External `.dx` reports never fabricate solver provenance, input hashes or
 *   atom counts: unknown fields are explicit `null` and UI renders `'Unknown'`.
 * - `parameters` contains ONLY canonical preparation and compute solver inputs;
 *   display-only palette/range/opacity values are never written into it.
 */
import { BOHR_TO_ANGSTROM } from './dx';
import type { ElectrostaticGridV1 } from './types';

export type FieldReportSourceKind = 'solver' | 'external-dx';
export type UnverifiedComponentClass = 'ligand' | 'cofactor' | 'metal';
export type UnverifiedOutcome = 'retained' | 'dropped' | 'renamed' | 'unknown';

export interface UnmatchedAtomEntry {
  chain: string;
  resSeq: number | string;
  iCode: string;
  resName: string;
  atomName: string;
  atomClass: 'heavy' | 'hydrogen';
  reason: string;
}

export interface RenamedAtomEntry {
  chain: string;
  resSeq: number | string;
  iCode: string;
  fromResName: string;
  toResName: string;
  fromAtomName: string;
  toAtomName: string;
}

export interface AddedAtomEntry {
  chain: string;
  resSeq: number | string;
  iCode: string;
  resName: string;
  atomName: string;
  isHydrogen: boolean;
}

export interface UnverifiedComponentEntry {
  chain: string;
  resSeq: number | string;
  iCode: string;
  resName: string;
  atomName?: string;
  componentClass: UnverifiedComponentClass;
  status: 'unverified';
  outcome: UnverifiedOutcome;
  reason: string;
}

export interface FieldReportDiff {
  unmatched: UnmatchedAtomEntry[];
  unmatchedTotal: number;
  unmatchedTruncated: boolean;
  renamed: RenamedAtomEntry[];
  renamedTotal: number;
  renamedTruncated: boolean;
  added: AddedAtomEntry[];
  addedTotal: number;
  addedHydrogenCount: number;
  addedHeavyCount: number;
  addedTruncated: boolean;
  unverified: UnverifiedComponentEntry[];
  unverifiedTotal: number;
  unverifiedTruncated: boolean;
}

export interface ElectrostaticFieldReport {
  reportVersion: 1;
  sourceKind: FieldReportSourceKind;
  input: {
    sha256: string | null;
    format: string | null;
    atomCount: number | null;
    heavyAtomCount: number | null;
    hydrogenCount: number | null;
    residueCount: number | null;
    chainCount: number | null;
  };
  prepared: {
    atomCount: number | null;
    heavyAtomCount: number | null;
    hydrogenCount: number | null;
    addedHydrogenCount: number | null;
    droppedHeavyAtomCount: number | null;
    unmatchedHeavyCount: number | null;
    residueCount: number | null;
  };
  tools: {
    pdb2pqr: { version: string | null; argv: string[] | null };
    apbs: { version: string | null; argv: string[] | null };
  };
  parameters: {
    prep: Record<string, unknown> | null;
    solver: Record<string, unknown> | null;
  };
  units: {
    length: string;
    potential: string;
    bohrToAngstrom?: number | null;
    temperatureUnit?: string;
    dxLengthUnits?: string | null;
    dxUnitsHeader?: string | null;
    unitSource: 'solver' | 'dx-header' | 'default-assumed';
    note?: string;
  };
  grid: {
    origin: number[];
    spacing: number[];
    dimensions: number[];
    voxelCount: number;
    dtype: string;
    byteOrder: string;
    valuesOrder: string;
    units: string;
    dxSha256?: string | null;
  };
  warnings: string[];
  diff: FieldReportDiff;
}

const EXTERNAL_DX_VALUES_ORDER = 'x-outer, y-middle, z-fastest ((i*ny + j)*nz + k)';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function nonNegInt(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

function strOrNum(v: unknown): number | string {
  return typeof v === 'number' && Number.isFinite(v) ? v : str(v, '');
}

function recOrNull(v: unknown): Record<string, unknown> | null {
  return isRecord(v) ? JSON.parse(JSON.stringify(v)) as Record<string, unknown> : null;
}

function strArrayOrNull(v: unknown): string[] | null {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : null;
}

function numArray(v: unknown): number[] | null {
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
  return [...v];
}

function residueFields(r: Record<string, unknown>) {
  return { chain: str(r.chain), resSeq: strOrNum(r.resSeq), iCode: str(r.iCode) };
}

function normalizeUnmatched(v: unknown): UnmatchedAtomEntry[] {
  if (!Array.isArray(v)) return [];
  const out: UnmatchedAtomEntry[] = [];
  for (const item of v) {
    if (!isRecord(item)) continue;
    out.push({
      ...residueFields(item),
      resName: str(item.resName),
      atomName: str(item.atomName),
      atomClass: item.atomClass === 'hydrogen' ? 'hydrogen' : 'heavy',
      reason: str(item.reason, 'not_in_prepared'),
    });
  }
  return out;
}

function normalizeRenamed(v: unknown): RenamedAtomEntry[] {
  if (!Array.isArray(v)) return [];
  const out: RenamedAtomEntry[] = [];
  for (const item of v) {
    if (!isRecord(item)) continue;
    out.push({
      ...residueFields(item),
      fromResName: str(item.fromResName),
      toResName: str(item.toResName),
      fromAtomName: str(item.fromAtomName),
      toAtomName: str(item.toAtomName),
    });
  }
  return out;
}

function normalizeAdded(v: unknown): AddedAtomEntry[] {
  if (!Array.isArray(v)) return [];
  const out: AddedAtomEntry[] = [];
  for (const item of v) {
    if (!isRecord(item)) continue;
    out.push({
      ...residueFields(item),
      resName: str(item.resName),
      atomName: str(item.atomName),
      isHydrogen: item.isHydrogen === true,
    });
  }
  return out;
}

function normalizeUnverified(v: unknown): UnverifiedComponentEntry[] {
  if (!Array.isArray(v)) return [];
  const out: UnverifiedComponentEntry[] = [];
  const classes: UnverifiedComponentClass[] = ['ligand', 'cofactor', 'metal'];
  const outcomes: UnverifiedOutcome[] = ['retained', 'dropped', 'renamed', 'unknown'];
  for (const item of v) {
    if (!isRecord(item)) continue;
    const cls = classes.includes(item.componentClass as UnverifiedComponentClass)
      ? (item.componentClass as UnverifiedComponentClass)
      : 'ligand';
    const outcome = outcomes.includes(item.outcome as UnverifiedOutcome)
      ? (item.outcome as UnverifiedOutcome)
      : 'unknown';
    out.push({
      ...residueFields(item),
      resName: str(item.resName),
      ...(typeof item.atomName === 'string' ? { atomName: item.atomName } : {}),
      componentClass: cls,
      status: 'unverified',
      outcome,
      reason: str(item.reason),
    });
  }
  return out;
}

/** Safe normalization of untrusted/persisted report JSON; returns null if malformed. */
export function normalizeFieldReport(raw: unknown): ElectrostaticFieldReport | null {
  if (!isRecord(raw)) return null;
  if (raw.reportVersion !== 1) return null;
  if (raw.sourceKind !== 'solver' && raw.sourceKind !== 'external-dx') return null;
  if (!isRecord(raw.input) || !isRecord(raw.prepared) || !isRecord(raw.tools) || !isRecord(raw.parameters)) {
    return null;
  }
  if (!isRecord(raw.units) || !isRecord(raw.grid) || !isRecord(raw.diff)) return null;

  const origin = numArray(raw.grid.origin);
  const spacing = numArray(raw.grid.spacing);
  const dimensions = numArray(raw.grid.dimensions);
  if (!origin || origin.length !== 3 || !spacing || spacing.length !== 3 || !dimensions || dimensions.length !== 3) {
    return null;
  }
  const nx = Math.max(0, Math.floor(dimensions[0]!));
  const ny = Math.max(0, Math.floor(dimensions[1]!));
  const nz = Math.max(0, Math.floor(dimensions[2]!));

  const p2q = isRecord(raw.tools.pdb2pqr) ? raw.tools.pdb2pqr : {};
  const apbs = isRecord(raw.tools.apbs) ? raw.tools.apbs : {};
  const unitSource =
    raw.units.unitSource === 'solver' || raw.units.unitSource === 'dx-header' || raw.units.unitSource === 'default-assumed'
      ? raw.units.unitSource
      : raw.sourceKind === 'solver' ? 'solver' : 'default-assumed';

  const unmatched = normalizeUnmatched(raw.diff.unmatched);
  const renamed = normalizeRenamed(raw.diff.renamed);
  const added = normalizeAdded(raw.diff.added);
  const unverified = normalizeUnverified(raw.diff.unverified);

  return {
    reportVersion: 1,
    sourceKind: raw.sourceKind,
    input: {
      sha256: strOrNull(raw.input.sha256),
      format: strOrNull(raw.input.format),
      atomCount: numOrNull(raw.input.atomCount),
      heavyAtomCount: numOrNull(raw.input.heavyAtomCount),
      hydrogenCount: numOrNull(raw.input.hydrogenCount),
      residueCount: numOrNull(raw.input.residueCount),
      chainCount: numOrNull(raw.input.chainCount),
    },
    prepared: {
      atomCount: numOrNull(raw.prepared.atomCount),
      heavyAtomCount: numOrNull(raw.prepared.heavyAtomCount),
      hydrogenCount: numOrNull(raw.prepared.hydrogenCount),
      addedHydrogenCount: numOrNull(raw.prepared.addedHydrogenCount),
      droppedHeavyAtomCount: numOrNull(raw.prepared.droppedHeavyAtomCount),
      unmatchedHeavyCount: numOrNull(raw.prepared.unmatchedHeavyCount),
      residueCount: numOrNull(raw.prepared.residueCount),
    },
    tools: {
      pdb2pqr: { version: strOrNull(p2q.version), argv: strArrayOrNull(p2q.argv) },
      apbs: { version: strOrNull(apbs.version), argv: strArrayOrNull(apbs.argv) },
    },
    parameters: { prep: recOrNull(raw.parameters.prep), solver: recOrNull(raw.parameters.solver) },
    units: {
      length: str(raw.units.length, 'angstrom'),
      potential: str(raw.units.potential, 'kT/e'),
      ...(raw.units.bohrToAngstrom !== undefined ? { bohrToAngstrom: numOrNull(raw.units.bohrToAngstrom) } : {}),
      ...(typeof raw.units.temperatureUnit === 'string' ? { temperatureUnit: raw.units.temperatureUnit } : {}),
      ...(raw.units.dxLengthUnits !== undefined ? { dxLengthUnits: strOrNull(raw.units.dxLengthUnits) } : {}),
      ...(raw.units.dxUnitsHeader !== undefined ? { dxUnitsHeader: strOrNull(raw.units.dxUnitsHeader) } : {}),
      unitSource,
      ...(typeof raw.units.note === 'string' ? { note: raw.units.note } : {}),
    },
    grid: {
      origin,
      spacing,
      dimensions: [nx, ny, nz],
      voxelCount: nx * ny * nz,
      dtype: str(raw.grid.dtype, 'float32'),
      byteOrder: str(raw.grid.byteOrder, 'little'),
      valuesOrder: str(raw.grid.valuesOrder, EXTERNAL_DX_VALUES_ORDER),
      units: str(raw.grid.units, 'kT/e'),
      ...(raw.grid.dxSha256 !== undefined ? { dxSha256: strOrNull(raw.grid.dxSha256) } : {}),
    },
    warnings: Array.isArray(raw.warnings) ? raw.warnings.filter((w): w is string => typeof w === 'string') : [],
    diff: {
      unmatched,
      unmatchedTotal: nonNegInt(raw.diff.unmatchedTotal, unmatched.length),
      unmatchedTruncated: raw.diff.unmatchedTruncated === true,
      renamed,
      renamedTotal: nonNegInt(raw.diff.renamedTotal, renamed.length),
      renamedTruncated: raw.diff.renamedTruncated === true,
      added,
      addedTotal: nonNegInt(raw.diff.addedTotal, added.length),
      addedHydrogenCount: nonNegInt(raw.diff.addedHydrogenCount, added.filter((a) => a.isHydrogen).length),
      addedHeavyCount: nonNegInt(raw.diff.addedHeavyCount, added.filter((a) => !a.isHydrogen).length),
      addedTruncated: raw.diff.addedTruncated === true,
      unverified,
      unverifiedTotal: nonNegInt(raw.diff.unverifiedTotal, unverified.length),
      unverifiedTruncated: raw.diff.unverifiedTruncated === true,
    },
  };
}

/**
 * Build an honest external `.dx` report: solver tools/versions/argv, canonical
 * compute parameters, input structure hash/atom counts and diff lists are all
 * unknown (`null` / empty diff marked not applicable in UI), never fabricated.
 */
export function createExternalDxReport(
  grid: ElectrostaticGridV1,
  options?: { fileName?: string | null },
): ElectrostaticFieldReport {
  const [nx, ny, nz] = grid.dimensions.map((n) => Math.max(0, Math.floor(Number(n)))) as [number, number, number];
  const dxUnitsHeader = typeof grid.provenance?.dxUnitsHeader === 'string' ? grid.provenance.dxUnitsHeader : null;
  const potential = grid.units || 'kT/e';
  const filePart = options?.fileName ? ` (${options.fileName})` : '';
  return {
    reportVersion: 1,
    sourceKind: 'external-dx',
    input: {
      sha256: null,
      format: null,
      atomCount: null,
      heavyAtomCount: null,
      hydrogenCount: null,
      residueCount: null,
      chainCount: null,
    },
    prepared: {
      atomCount: null,
      heavyAtomCount: null,
      hydrogenCount: null,
      addedHydrogenCount: null,
      droppedHeavyAtomCount: null,
      unmatchedHeavyCount: null,
      residueCount: null,
    },
    tools: {
      pdb2pqr: { version: null, argv: null },
      apbs: { version: null, argv: null },
    },
    parameters: { prep: null, solver: null },
    units: {
      length: 'angstrom',
      potential,
      bohrToAngstrom: BOHR_TO_ANGSTROM,
      dxLengthUnits: grid.provenance?.dxLengthUnits ?? 'angstrom',
      dxUnitsHeader,
      unitSource: dxUnitsHeader ? 'dx-header' : 'default-assumed',
      note:
        dxUnitsHeader
          ? 'External .dx potential unit read from DX units header; structure and solver provenance are unverified.'
          : 'External .dx carries no verified solver unit header; canonical grid potential unit (kT/e default) is shown, solver provenance unknown.',
    },
    grid: {
      origin: [...grid.origin],
      spacing: [...grid.spacing],
      dimensions: [nx, ny, nz],
      voxelCount: nx * ny * nz,
      dtype: 'float32',
      byteOrder: 'little',
      valuesOrder:
        typeof grid.provenance?.valuesOrder === 'string'
          ? grid.provenance.valuesOrder
          : EXTERNAL_DX_VALUES_ORDER,
      units: potential,
      dxSha256: typeof grid.provenance?.dxSha256 === 'string' ? grid.provenance.dxSha256 : null,
    },
    warnings: [
      `External .dx import${filePart}: solver versions, structure preparation, input structure summary and atom diff were not recorded by MolStudio and remain Unknown.`,
    ],
    diff: {
      unmatched: [], unmatchedTotal: 0, unmatchedTruncated: false,
      renamed: [], renamedTotal: 0, renamedTruncated: false,
      added: [], addedTotal: 0, addedHydrogenCount: 0, addedHeavyCount: 0, addedTruncated: false,
      unverified: [], unverifiedTotal: 0, unverifiedTruncated: false,
    },
  };
}

/** Serialize a report as pretty JSON suitable for file export. */
export function electrostaticsReportToJson(report: ElectrostaticFieldReport): string {
  return JSON.stringify(report, null, 2) + '\n';
}

/** Deep-clone a fieldReports map so project/undo snapshots never alias state. */
export function cloneFieldReports(
  map: Record<string, ElectrostaticFieldReport> | undefined,
): Record<string, ElectrostaticFieldReport> {
  if (!map) return {};
  return JSON.parse(JSON.stringify(map)) as Record<string, ElectrostaticFieldReport>;
}

/** Normalize an untrusted map (e.g. from ProjectFile JSON), skipping invalid entries. */
export function normalizeFieldReports(raw: unknown): Record<string, ElectrostaticFieldReport> {
  if (!isRecord(raw)) return {};
  const out: Record<string, ElectrostaticFieldReport> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key) continue;
    const norm = normalizeFieldReport(value);
    if (norm) out[key] = norm;
  }
  return out;
}
