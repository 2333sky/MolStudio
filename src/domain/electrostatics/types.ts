/**
 * Versioned electrostatic potential grid and service contract types (issue #22, PR-E4a).
 *
 * Coordinate & value conventions:
 * - `origin` and `spacing` are in Angstrom in the input PDB structure coordinate frame.
 * - `units` is canonical potential unit `'kT/e'` (k_B T / elementary charge thermal voltage).
 * - `values` is ordered x-outer, y-middle, z-fastest (OpenDX / APBS order):
 *     value(i, j, k) = values[(i * ny + j) * nz + k]
 *   where i indexes x (0..nx-1), j indexes y (0..ny-1), k indexes z (0..nz-1).
 */

import type { ElectrostaticFieldReport } from './report';

export type Vec3 = [number, number, number];

export interface ElectrostaticProvenance {
  generator?: string;
  pdb2pqrVersion?: string;
  pdb2pqrArgv?: string[];
  apbsArgv?: string[];
  apbsInput?: string;
  inputFormat?: string;
  inputSha256?: string;
  structureAtomCount?: number;
  prepSummary?: {
    inputAtomCount: number;
    pqrAtomCount: number;
    droppedAtomCount: number | null;
    atomRetentionVerified?: boolean;
    inputHeavyAtomCount?: number;
    pqrHeavyAtomCount?: number;
    warnings: string[];
  };
  dxSha256?: string;
  dxLengthUnits?: 'angstrom' | 'bohr';
  dxUnitsHeader?: string | null;
  bohrToAngstrom?: number;
  valuesOrder?: string;
  report?: ElectrostaticFieldReport;
  gridStatistics?: { min: number; max: number; mean: number; absmax: number };
  [key: string]: unknown;
}

export interface ElectrostaticGridV1 {
  formatVersion: 1;
  origin: Vec3;
  spacing: Vec3;
  dimensions: Vec3;
  units: string;
  values: Float32Array | number[];
  structureFingerprint: string;
  prepParams: Record<string, string | number | boolean>;
  solver: {
    name: 'APBS';
    version: string;
    parameters: Record<string, unknown>;
  };
  createdAt: string;
  cacheKey: string;
  provenance?: ElectrostaticProvenance;
}

export type ElectrostaticGridErrorCode = 'INVALID_GRID' | 'FINGERPRINT_MISMATCH';

export class ElectrostaticGridError extends Error {
  readonly code: ElectrostaticGridErrorCode;

  constructor(code: ElectrostaticGridErrorCode, message: string) {
    super(message);
    this.name = 'ElectrostaticGridError';
    this.code = code;
  }
}

export interface ElectrostaticPrepParamsInput {
  forcefield?: 'AMBER' | 'CHARMM' | 'PARSE';
  ph?: number;
  dropWater?: boolean;
  titrationStateMethod?: 'propka';
}

export interface ElectrostaticSolverParamsInput {
  method?: 'mg-auto' | 'mg-manual';
  dime?: Vec3;
  pdie?: number;
  sdie?: number;
  ionicStrength?: number;
  temperature?: number;
  fglen?: Vec3 | null;
  cglen?: Vec3 | null;
  glen?: Vec3 | null;
  spacing?: Vec3 | null;
  bcfl?: 'sdh' | 'mdh' | 'dir' | 'zer';
  srad?: number;
}

export interface ElectrostaticJobRequestBody {
  structure: string;
  format?: 'pdb';
  structureFingerprint?: string;
  prep?: ElectrostaticPrepParamsInput;
  solver?: ElectrostaticSolverParamsInput;
}

export type ElectrostaticJobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ElectrostaticJobSnapshot {
  jobId: string;
  status: ElectrostaticJobState;
  stage: 'prep' | 'solve' | null;
  cacheKey: string;
  structureFingerprint: string;
  prepParams: Record<string, string | number | boolean>;
  solverParameters: Record<string, unknown>;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: { code: string; message: string; stage?: string; stderrTail?: string } | null;
  grid: (Omit<ElectrostaticGridV1, 'values'> & { values?: Float32Array | number[] }) | null;
  report?: ElectrostaticFieldReport | null;
}

export interface ElectrostaticSubmitResponse {
  jobId: string;
  status: ElectrostaticJobState;
  cacheKey: string;
  cacheHit: boolean;
  deduplicated?: boolean;
  job?: ElectrostaticJobSnapshot;
}

export interface ElectrostaticCapabilities {
  available: boolean;
  missing: string[];
  reasons: string[];
  versions: { apbs: string | null; pdb2pqr: string | null };
  expectedVersions?: { apbs: string; pdb2pqr: string };
  limits?: Record<string, number>;
  [key: string]: unknown;
}

export interface ElectrostaticPrerequisiteError {
  error: 'solver_unavailable' | string;
  code?: string;
  available: false;
  missing: string[];
  reasons: string[];
  message: string;
  prerequisite?: string;
}

export interface SampleTrilinearOptions {
  /** 'reject' (default): throw RangeError outside grid node extents. 'clamp': clamp to boundary. */
  outside?: 'reject' | 'clamp';
}
