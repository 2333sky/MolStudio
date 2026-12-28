/**
 * Pure OpenDX scalar-field parser and trilinear sampler for electrostatics
 * surface coloring (PR-E0 spike for issue #22 E4).
 *
 * Why a dedicated parser instead of `mol-io/reader/dx/parser.js`:
 * - Mol* `parseDx` reads binary `float64` as little-endian only and builds
 *   `volumeFromDx` transform with diagonal `Mat4.fromScaling(header.h)` plus
 *   translation `header.min`, dropping off-diagonal `delta` components.
 * - OpenDX `origin` is the coordinate of grid point (0, 0, 0) and `delta` lines
 *   are the full basis vectors for steps along axes i, j, k.
 * - Data values in an OpenDX file are ordered with the last axis (k / z)
 *   increasing fastest: linear index = i * (ny * nz) + j * nz + k.
 *   Mol* `Tensor.Space([nx, ny, nz], [0, 1, 2])` uses this exact layout.
 *
 * APBS `write pot dx` writes ASCII `type float rank 0` values in `kT/e` (default
 * 298.15 K or input `temp`), with `origin`/`delta` in Angstroms, and emits NO
 * machine-readable unit header line. Unit provenance therefore has to come
 * from the solver service manifest/input and is cross-checked here against any
 * unit tag present in comments.
 */
export const BOHR_TO_ANGSTROM = 0.529177210903;
/** k_B / e expressed in mV per Kelvin (CODATA 2018: 8.617333262e-2 mV/K). */
export const KB_OVER_E_MV_PER_K = 8.617333262e-2;
export const DEFAULT_DX_VOXEL_CAP = 8_000_000;

export type PotentialUnit = 'kT/e' | 'mV' | 'V' | 'Hartree/e' | 'unknown';

export type Vec3Tuple = [number, number, number];
export type DeltaMatrix = [Vec3Tuple, Vec3Tuple, Vec3Tuple];

export interface OpenDxGrid {
  nx: number;
  ny: number;
  nz: number;
  /** Coordinate of grid point (0, 0, 0). */
  origin: Vec3Tuple;
  /** Lattice step vectors: deltas[0] for i (+x), deltas[1] for j (+y), deltas[2] for k (+z). */
  deltas: DeltaMatrix;
  /** Scalar values, z fastest: index = i * (ny * nz) + j * nz + k. Length nx*ny*nz. */
  values: Float64Array;
  axisAligned: boolean;
  /** Declared unit from solver provenance (options.unit), NOT guessed from data. */
  unit: PotentialUnit;
  temperatureK?: number;
  /** Unit-like token found in `# ...` comment lines, if any (diagnostic only). */
  commentUnitHint: string | null;
}

export interface ParseOpenDxOptions {
  unit?: PotentialUnit;
  temperatureK?: number;
  voxelCap?: number;
  /**
   * When true (default), throw if any off-diagonal delta magnitude exceeds
   * `diagonalTolerance` times the corresponding diagonal delta (guards against
   * rotated/non-orthogonal grids unless explicitly handled downstream).
   * Our trilinear sampler itself supports the full affine basis either way.
   */
  requireAxisAligned?: boolean;
  diagonalTolerance?: number;
}

export interface SampleOpenDxOptions {
  /** If true, clamp fractional index coords into [0, n-1] instead of returning undefined outside. */
  clampToBounds?: boolean;
}

export function ktPerEToMilliVolts(ktPerE: number, temperatureK = 298.15): number {
  return ktPerE * KB_OVER_E_MV_PER_K * temperatureK;
}

function parseNumbers(tokens: readonly string[]): number[] {
  return tokens.map((t) => {
    const n = Number(t);
    if (!Number.isFinite(n)) throw new Error(`Invalid numeric token in OpenDX header: "${t}"`);
    return n;
  });
}

function invert3x3(m: number[][]): number[][] {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-20) throw new Error('OpenDX delta basis matrix is singular.');
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

function readAsciiLine(bytes: Uint8Array, start: number): { line: string; next: number } {
  let end = start;
  while (end < bytes.length && bytes[end] !== 0x0a) end++;
  let sliceEnd = end;
  if (sliceEnd > start && bytes[sliceEnd - 1] === 0x0d) sliceEnd--;
  const line = new TextDecoder('utf-8').decode(bytes.subarray(start, sliceEnd));
  return { line, next: end < bytes.length ? end + 1 : end };
}

export function parseOpenDx(input: string | Uint8Array, options: ParseOpenDxOptions = {}): OpenDxGrid {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const voxelCap = options.voxelCap ?? DEFAULT_DX_VOXEL_CAP;
  const requireAxisAligned = options.requireAxisAligned ?? true;
  const diagTol = options.diagonalTolerance ?? 1e-6;

  let counts: Vec3Tuple | null = null;
  let origin: Vec3Tuple | null = null;
  const deltas: Vec3Tuple[] = [];
  let items: number | null = null;
  let valueType: 'float' | 'double' = 'float';
  let binary: false | 'big' | 'little' = false;
  let offset = 0;
  let dataStart = -1;
  const comments: string[] = [];

  while (offset < bytes.length && dataStart === -1) {
    const { line, next } = readAsciiLine(bytes, offset);
    offset = next;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      comments.push(trimmed);
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (lower.startsWith('object')) {
      const countsMatch = /\bclass\s+gridpositions\s+counts\s+(-?\d+)\s+(-?\d+)\s+(-?\d+)/i.exec(trimmed);
      if (countsMatch) {
        counts = [Number(countsMatch[1]), Number(countsMatch[2]), Number(countsMatch[3])];
      }
      const arrayMatch = /\bclass\s+array\b/i.exec(trimmed);
      if (arrayMatch) {
        const itemsMatch = /\bitems\s+(\d+)/i.exec(trimmed);
        if (itemsMatch) items = Number(itemsMatch[1]);
        const typeMatch = /\btype\s+(float|double)\b/i.exec(trimmed);
        if (typeMatch) valueType = typeMatch[1].toLowerCase() as 'float' | 'double';
      }
    } else if (lower.startsWith('origin')) {
      const v = parseNumbers(trimmed.split(/\s+/).slice(1));
      if (v.length < 3) throw new Error('OpenDX origin requires 3 components.');
      origin = [v[0], v[1], v[2]];
    } else if (lower.startsWith('delta')) {
      const v = parseNumbers(trimmed.split(/\s+/).slice(1));
      if (v.length < 3) throw new Error('OpenDX delta requires 3 components.');
      deltas.push([v[0], v[1], v[2]]);
    }
    const dfIdx = lower.indexOf('data follows');
    if (dfIdx >= 0) {
      // In OpenDX the optional encoding clause precedes 'data follows':
      // `... items N [type float] binary [little|big endian] data follows`.
      const head = lower.slice(0, dfIdx + 'data follows'.length);
      if (head.includes('binary')) {
        if (head.includes('little endian')) binary = 'little';
        else if (head.includes('big endian')) binary = 'big';
        else binary = 'big'; // OpenDX default endianness is big-endian
      } else {
        binary = false;
      }
      dataStart = offset;
    }
  }

  if (!counts || !origin || deltas.length !== 3 || items === null || dataStart < 0) {
    throw new Error('Incomplete OpenDX header: need gridpositions counts, origin, 3 deltas, items, data follows.');
  }
  const [nx, ny, nz] = counts;
  if (nx < 2 || ny < 2 || nz < 2) {
    throw new Error(`OpenDX counts must all be >= 2 for trilinear sampling, got ${nx} ${ny} ${nz}.`);
  }
  const expectedItems = nx * ny * nz;
  if (items !== expectedItems) {
    throw new Error(`OpenDX items (${items}) does not match counts product (${expectedItems}).`);
  }
  if (expectedItems > voxelCap) {
    throw new Error(`OpenDX voxel count ${expectedItems} exceeds cap ${voxelCap}.`);
  }

  const axisAligned = deltas.every((d, axis) => d.every((c, other) => other === axis || Math.abs(c) <= diagTol * Math.abs(d[axis])));
  if (requireAxisAligned && !axisAligned) {
    throw new Error('OpenDX delta basis is non-axis-aligned (off-diagonal components present).');
  }

  const values = new Float64Array(expectedItems);
  if (!binary) {
    const text = new TextDecoder('utf-8').decode(bytes.subarray(dataStart));
    // Stop at next OpenDX object boundary if present (e.g. field attributes).
    const objIdx = text.search(/\n\s*object\s+/);
    const dataText = objIdx >= 0 ? text.slice(0, objIdx) : text;
    const tokens = dataText.trim().split(/\s+/).filter(Boolean);
    if (tokens.length < expectedItems) {
      throw new Error(`OpenDX ASCII data has ${tokens.length} values, expected ${expectedItems}.`);
    }
    for (let i = 0; i < expectedItems; i++) {
      const v = Number(tokens[i]);
      if (!Number.isFinite(v)) throw new Error(`Non-finite OpenDX value at index ${i}: "${tokens[i]}"`);
      values[i] = v;
    }
  } else {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const little = binary === 'little';
    const stride = valueType === 'double' ? 8 : 4;
    if (bytes.byteLength - dataStart < expectedItems * stride) {
      throw new Error('OpenDX binary data section is shorter than expected byte count.');
    }
    for (let i = 0; i < expectedItems; i++) {
      const pos = dataStart + i * stride;
      values[i] = valueType === 'double' ? dv.getFloat64(pos, little) : dv.getFloat32(pos, little);
    }
  }

  const commentUnitHint = (() => {
    const joined = comments.join(' ');
    if (/kT\/e|k_b\s*T\s*\/\s*e|kbT\/e/i.test(joined)) return 'kT/e';
    if (/\bmV\b/.test(joined)) return 'mV';
    if (/\bkcal\/mol/i.test(joined)) return 'kcal/mol';
    return null;
  })();

  return {
    nx, ny, nz,
    origin,
    deltas: [deltas[0], deltas[1], deltas[2]],
    values,
    axisAligned,
    unit: options.unit ?? 'unknown',
    temperatureK: options.temperatureK,
    commentUnitHint,
  };
}

/**
 * Sample grid at a world/model-space Cartesian position using trilinear
 * interpolation in fractional lattice coordinates. Returns `undefined` outside
 * [0, n-1] on any axis unless `clampToBounds` is set.
 */
export function sampleOpenDxGrid(
  grid: OpenDxGrid,
  position: ArrayLike<number>,
  options: SampleOpenDxOptions = {},
  invBasisCache?: { basis: DeltaMatrix; inv: number[][] },
): number | undefined {
  // Lattice basis columns = delta vectors d0, d1, d2: B[row][col] = deltas[col][row].
  const B = [
    [grid.deltas[0][0], grid.deltas[1][0], grid.deltas[2][0]],
    [grid.deltas[0][1], grid.deltas[1][1], grid.deltas[2][1]],
    [grid.deltas[0][2], grid.deltas[1][2], grid.deltas[2][2]],
  ];
  const inv = invBasisCache && invBasisCache.basis === grid.deltas ? invBasisCache.inv : invert3x3(B);
  const px = position[0] - grid.origin[0];
  const py = position[1] - grid.origin[1];
  const pz = position[2] - grid.origin[2];
  let u = inv[0][0] * px + inv[0][1] * py + inv[0][2] * pz;
  let v = inv[1][0] * px + inv[1][1] * py + inv[1][2] * pz;
  let w = inv[2][0] * px + inv[2][1] * py + inv[2][2] * pz;
  const maxU = grid.nx - 1;
  const maxV = grid.ny - 1;
  const maxW = grid.nz - 1;
  // Epsilon tolerance prevents exact boundary grid planes from falling out due
  // to binary floating point rounding (e.g. (origin + n*h - origin)/h = n + 4e-16).
  const eps = 1e-7;
  if (options.clampToBounds) {
    u = Math.min(maxU, Math.max(0, u));
    v = Math.min(maxV, Math.max(0, v));
    w = Math.min(maxW, Math.max(0, w));
  } else if (u < -eps || v < -eps || w < -eps || u > maxU + eps || v > maxV + eps || w > maxW + eps) {
    return undefined;
  } else {
    u = Math.min(maxU, Math.max(0, u));
    v = Math.min(maxV, Math.max(0, v));
    w = Math.min(maxW, Math.max(0, w));
  }
  const i0 = Math.min(maxU - 1, Math.max(0, Math.floor(u)));
  const j0 = Math.min(maxV - 1, Math.max(0, Math.floor(v)));
  const k0 = Math.min(maxW - 1, Math.max(0, Math.floor(w)));
  const tu = Math.min(1, Math.max(0, u - i0));
  const tv = Math.min(1, Math.max(0, v - j0));
  const tw = Math.min(1, Math.max(0, w - k0));
  const nz = grid.nz;
  const nyNz = grid.ny * nz;
  const at = (ii: number, jj: number, kk: number) => grid.values[ii * nyNz + jj * nz + kk];
  const c00 = at(i0, j0, k0) * (1 - tw) + at(i0, j0, k0 + 1) * tw;
  const c01 = at(i0, j0 + 1, k0) * (1 - tw) + at(i0, j0 + 1, k0 + 1) * tw;
  const c10 = at(i0 + 1, j0, k0) * (1 - tw) + at(i0 + 1, j0, k0 + 1) * tw;
  const c11 = at(i0 + 1, j0 + 1, k0) * (1 - tw) + at(i0 + 1, j0 + 1, k0 + 1) * tw;
  const c0 = c00 * (1 - tv) + c01 * tv;
  const c1 = c10 * (1 - tv) + c11 * tv;
  return c0 * (1 - tu) + c1 * tu;
}
