import type { ElectrostaticGridV1, SampleTrilinearOptions } from './types';

/**
 * O(1) trilinear interpolation of an ElectrostaticGridV1 at (x, y, z) in Angstrom.
 *
 * Call validateElectrostaticGrid(grid, expectedFingerprint) ONCE before sampling
 * many surface vertices (this function intentionally avoids O(nx*ny*nz) scans).
 *
 * Index convention: values[(i * ny + j) * nz + k] (z fastest — matches OpenDX).
 * Outside behavior: default 'reject' throws RangeError if point lies outside the
 * grid node extents (1e-9 fractional tolerance for exact-corner float rounding);
 * 'clamp' clamps fractional indices to [0, n-1].
 */
export function sampleTrilinear(
  grid: ElectrostaticGridV1,
  x: number,
  y: number,
  z: number,
  options?: SampleTrilinearOptions,
): number {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    throw new RangeError(`sampleTrilinear coordinates must be finite, got (${x}, ${y}, ${z})`);
  }
  const outside = options?.outside ?? 'reject';
  if (outside !== 'reject' && outside !== 'clamp') {
    throw new RangeError(`outside must be 'reject' or 'clamp', got ${String(outside)}`);
  }

  const [nx, ny, nz] = grid.dimensions;
  const [ox, oy, oz] = grid.origin;
  const [sx, sy, sz] = grid.spacing;
  const values = grid.values;

  const fxyz = [x, y, z];
  const o = [ox, oy, oz];
  const s = [sx, sy, sz];
  const n = [nx, ny, nz];
  const f = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    let fcoord = (fxyz[axis] - o[axis]) / s[axis];
    if (outside === 'reject' && (fcoord < -1e-9 || fcoord > n[axis] - 1 + 1e-9)) {
      throw new RangeError(
        `Point (${x}, ${y}, ${z}) is outside grid bounds (origin=[${ox},${oy},${oz}], spacing=[${sx},${sy},${sz}], dims=[${nx},${ny},${nz}])`,
      );
    }
    fcoord = Math.min(Math.max(fcoord, 0), n[axis] - 1);
    f[axis] = fcoord;
  }

  const lo = [0, 0, 0];
  const hi = [0, 0, 0];
  const t = [0, 0, 0];
  for (let axis = 0; axis < 3; axis++) {
    if (n[axis] === 1) {
      lo[axis] = 0;
      hi[axis] = 0;
      t[axis] = 0;
    } else {
      const i0 = Math.min(Math.floor(f[axis]), n[axis] - 2);
      lo[axis] = i0;
      hi[axis] = i0 + 1;
      t[axis] = f[axis] - i0;
    }
  }

  const strideY = nz;
  const strideX = ny * nz;
  const x0o = lo[0] * strideX, x1o = hi[0] * strideX;
  const y0o = lo[1] * strideY, y1o = hi[1] * strideY;
  const z0 = lo[2], z1 = hi[2];

  const c000 = values[x0o + y0o + z0];
  const c001 = values[x0o + y0o + z1];
  const c010 = values[x0o + y1o + z0];
  const c011 = values[x0o + y1o + z1];
  const c100 = values[x1o + y0o + z0];
  const c101 = values[x1o + y0o + z1];
  const c110 = values[x1o + y1o + z0];
  const c111 = values[x1o + y1o + z1];

  const c00 = c000 * (1 - t[0]) + c100 * t[0];
  const c01 = c001 * (1 - t[0]) + c101 * t[0];
  const c10 = c010 * (1 - t[0]) + c110 * t[0];
  const c11 = c011 * (1 - t[0]) + c111 * t[0];
  const c0 = c00 * (1 - t[1]) + c10 * t[1];
  const c1 = c01 * (1 - t[1]) + c11 * t[1];
  return c0 * (1 - t[2]) + c1 * t[2];
}
