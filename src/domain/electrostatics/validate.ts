import { ElectrostaticGridError, type ElectrostaticGridV1 } from './types';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isVec3(v: unknown, predicate: (n: number) => boolean): v is [number, number, number] {
  return (
    Array.isArray(v) &&
    v.length === 3 &&
    v.every((x) => typeof x === 'number' && predicate(x))
  );
}

/**
 * Strict validator for ElectrostaticGridV1 (handoff #22 PR-E4 AC4).
 * Returns the typed grid on success; throws ElectrostaticGridError on any defect,
 * and ElectrostaticGridError with code 'FINGERPRINT_MISMATCH' when structure identity differs.
 */
export function validateElectrostaticGrid(
  raw: unknown,
  expectedFingerprint?: string,
): ElectrostaticGridV1 {
  if (!isPlainObject(raw)) {
    throw new ElectrostaticGridError('INVALID_GRID', 'Electrostatic grid must be a plain object');
  }
  if (raw.formatVersion !== 1) {
    throw new ElectrostaticGridError('INVALID_GRID', `Unsupported formatVersion: ${String(raw.formatVersion)} (expected 1)`);
  }
  if (
    !isVec3(raw.dimensions, (n) => Number.isInteger(n) && n >= 1) ||
    !Number.isSafeInteger(raw.dimensions[0] * raw.dimensions[1] * raw.dimensions[2])
  ) {
    throw new ElectrostaticGridError('INVALID_GRID', 'dimensions must be 3 positive integers');
  }
  const [nx, ny, nz] = raw.dimensions;
  const expectedCount = nx * ny * nz;

  if (!isVec3(raw.origin, (n) => Number.isFinite(n))) {
    throw new ElectrostaticGridError('INVALID_GRID', 'origin must be 3 finite numbers (Angstrom)');
  }
  if (!isVec3(raw.spacing, (n) => Number.isFinite(n) && n > 0)) {
    throw new ElectrostaticGridError('INVALID_GRID', 'spacing must be 3 finite positive numbers (Angstrom)');
  }
  if (typeof raw.units !== 'string' || raw.units.trim().length === 0) {
    throw new ElectrostaticGridError('INVALID_GRID', 'units must be a non-empty string (e.g. kT/e)');
  }

  const values = raw.values;
  const isNumericArray = Array.isArray(values) || (ArrayBuffer.isView(values) && !(values instanceof DataView));
  if (!isNumericArray) {
    throw new ElectrostaticGridError('INVALID_GRID', 'values must be a number[] or TypedArray (Float32Array)');
  }
  const arr = values as ArrayLike<number>;
  if (arr.length !== expectedCount) {
    throw new ElectrostaticGridError(
      'INVALID_GRID',
      `values.length (${arr.length}) !== nx*ny*nz (${expectedCount})`,
    );
  }
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new ElectrostaticGridError('INVALID_GRID', `values[${i}] is not finite: ${String(v)}`);
    }
  }

  if (typeof raw.structureFingerprint !== 'string' || raw.structureFingerprint.trim().length === 0) {
    throw new ElectrostaticGridError('INVALID_GRID', 'structureFingerprint must be a non-empty string');
  }
  if (expectedFingerprint !== undefined && raw.structureFingerprint !== expectedFingerprint) {
    throw new ElectrostaticGridError(
      'FINGERPRINT_MISMATCH',
      `Grid structureFingerprint '${raw.structureFingerprint}' does not match current structure '${expectedFingerprint}' (stale result rejected)`,
    );
  }

  if (!isPlainObject(raw.prepParams)) {
    throw new ElectrostaticGridError('INVALID_GRID', 'prepParams must be an object');
  }
  for (const [k, v] of Object.entries(raw.prepParams)) {
    const t = typeof v;
    if ((t !== 'string' && t !== 'number' && t !== 'boolean') || (t === 'number' && !Number.isFinite(v))) {
      throw new ElectrostaticGridError('INVALID_GRID', `prepParams.${k} must be a finite string/number/boolean`);
    }
  }

  if (!isPlainObject(raw.solver) || typeof raw.solver.name !== 'string' || raw.solver.name.trim().length === 0) {
    throw new ElectrostaticGridError('INVALID_GRID', 'solver.name must be a non-empty string (APBS)');
  }
  if (typeof raw.solver.version !== 'string' || raw.solver.version.trim().length === 0) {
    throw new ElectrostaticGridError('INVALID_GRID', 'solver.version must be a non-empty string');
  }
  if (!isPlainObject(raw.solver.parameters)) {
    throw new ElectrostaticGridError('INVALID_GRID', 'solver.parameters must be an object');
  }

  if (typeof raw.createdAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(raw.createdAt) || Number.isNaN(Date.parse(raw.createdAt))) {
    throw new ElectrostaticGridError('INVALID_GRID', 'createdAt must be an ISO-8601 timestamp');
  }
  if (typeof raw.cacheKey !== 'string' || raw.cacheKey.trim().length === 0) {
    throw new ElectrostaticGridError('INVALID_GRID', 'cacheKey must be a non-empty string');
  }

  return raw as unknown as ElectrostaticGridV1;
}
