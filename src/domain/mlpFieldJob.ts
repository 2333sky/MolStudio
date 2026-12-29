/**
 * Chunked / transferable MLP field computation core.
 *
 * Pure, platform-agnostic module shared by:
 *  - the Web Worker entry (`src/engine/mlpField.worker.ts`),
 *  - the main-thread cooperative fallback when `Worker` is unavailable, and
 *    unit tests exercising the exact worker protocol over a simulated port.
 *
 * Numerical parity with `computeMlpField` (`src/domain/mlpField.ts`):
 *  - Grid bounds/origin/dimensions use the exact same arithmetic on all finite
 *    input atom coordinates (including `f_i === 0` atoms), checked against the
 *    byte budget BEFORE allocating the grid `Float32Array`.
 *  - Each voxel's accumulator is updated with `weight * Math.exp(-Math.sqrt(d2))`
 *    for atoms `0..atomCount-1` in the original `f_i !== 0` order. Slicing by Z
 *    plane (`k` range) partitions disjoint voxels per slab and never reorders
 *    additions to any voxel, so results are bit-identical to `computeMlpField`.
 */
import {
  MLP_DEFAULT_GRID_MARGIN,
  MLP_DEFAULT_MAX_DISTANCE,
  MLP_DEFAULT_MAX_GRID_BYTES,
  MLP_DEFAULT_SPACING,
  MLP_SHRINK_HINT,
  mlpFiForAtom,
  type ComputeMlpOptions,
  type MlpAtomInput,
  type MlpField,
} from './mlpField';

/** Bounded progress posts per job so postMessage overhead stays negligible. */
export const MLP_MAX_PROGRESS_CHUNKS = 50;

export interface MlpFieldPlan {
  origin: [number, number, number];
  spacing: number;
  dimensions: [number, number, number];
  maxDistance: number;
  /** Active atoms with `f_i !== 0` (length matches coords/weights). */
  atomCount: number;
  /** Compact xyz triples of active atoms; transferred to the worker. */
  coords: Float64Array;
  /** Lipophilicity parameters `f_i` of active atoms; transferred to the worker. */
  weights: Float64Array;
  totalVoxels: number;
  estimatedBytes: number;
}

export interface MlpWorkerStartRequest {
  type: 'start';
  jobId: string;
  coords: Float64Array;
  weights: Float64Array;
  origin: [number, number, number];
  dims: [number, number, number];
  spacing: number;
  maxDistance: number;
}

export type MlpWorkerRequest = MlpWorkerStartRequest | { type: 'cancel'; jobId: string };

export type MlpWorkerResponse =
  | { type: 'progress'; jobId: string; completed: number; total: number }
  | {
      type: 'done';
      jobId: string;
      values: Float32Array;
      origin: [number, number, number];
      dims: [number, number, number];
      spacing: number;
      computeMs?: number;
      peakHeapBytes?: number;
    }
  | { type: 'error'; jobId: string; message: string; cancelled?: boolean };

export function mlpBudgetError(detail: string): Error {
  return new Error(`MLP grid allocation rejected: ${detail}. ${MLP_SHRINK_HINT}`);
}

export function mlpCancelledError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('MLP field computation was cancelled.', 'AbortError');
  }
  const err = new Error('MLP field computation was cancelled.');
  err.name = 'AbortError';
  return err;
}

export function isMlpCancelledError(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError');
}

/**
 * Validate options and compute grid geometry + byte budget check BEFORE any grid
 * allocation, then pack active (`f_i !== 0`) atom coordinates and weights into
 * contiguous transferable Float64Arrays.
 */
export function planMlpField(
  atoms: readonly MlpAtomInput[],
  options: ComputeMlpOptions = {},
): MlpFieldPlan {
  const spacing = options.spacing ?? MLP_DEFAULT_SPACING;
  const maxDistance = options.maxDistance ?? MLP_DEFAULT_MAX_DISTANCE;
  const gridMargin = options.gridMargin ?? MLP_DEFAULT_GRID_MARGIN;
  if (!(spacing > 0) || !Number.isFinite(spacing)) {
    throw mlpBudgetError('grid spacing must be a finite positive number');
  }
  if (!Number.isFinite(maxDistance) || maxDistance < 0 || !Number.isFinite(gridMargin) || gridMargin < 0) {
    throw mlpBudgetError('maxDistance and gridMargin must be finite non-negative numbers');
  }
  const maxGridBytes = options.maxGridBytes ?? MLP_DEFAULT_MAX_GRID_BYTES;
  if (!Number.isFinite(maxGridBytes) || maxGridBytes <= 0) {
    throw mlpBudgetError('maxGridBytes budget must be a finite positive number');
  }

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const a of atoms) {
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) continue;
    if (a.x < minX) minX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.z < minZ) minZ = a.z;
    if (a.x > maxX) maxX = a.x;
    if (a.y > maxY) maxY = a.y;
    if (a.z > maxZ) maxZ = a.z;
  }
  if (
    !Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) || !Number.isFinite(maxY) || !Number.isFinite(maxZ)
  ) {
    throw new Error('No atoms with finite coordinates available to compute an MLP field.');
  }

  const bounds: Array<{ lo: number; n: number }> = [];
  for (const [loRaw, hiRaw] of [
    [minX - gridMargin, maxX + gridMargin],
    [minY - gridMargin, maxY + gridMargin],
    [minZ - gridMargin, maxZ + gridMargin],
  ]) {
    if (!Number.isFinite(loRaw) || !Number.isFinite(hiRaw)) {
      throw mlpBudgetError('non-finite bounding coordinates');
    }
    const span = hiRaw - loRaw;
    if (!Number.isFinite(span)) {
      throw mlpBudgetError('non-finite coordinate span');
    }
    const rem = span % spacing;
    const adjustment = (rem === 0 ? 0 : (spacing - rem) % spacing) / 2;
    const lo = loRaw - adjustment;
    const hi = hiRaw + adjustment;
    const ngrid = Math.round((hi - lo) / spacing);
    const n = ngrid + 1;
    if (
      !Number.isFinite(lo) || !Number.isFinite(hi) ||
      !Number.isSafeInteger(ngrid) || ngrid < 0 ||
      !Number.isSafeInteger(n) || n < 1
    ) {
      throw mlpBudgetError('grid node count is not a positive safe integer');
    }
    bounds.push({ lo, n });
  }

  const origin: [number, number, number] = [bounds[0]!.lo, bounds[1]!.lo, bounds[2]!.lo];
  const dimensions: [number, number, number] = [bounds[0]!.n, bounds[1]!.n, bounds[2]!.n];
  const totalVoxels = dimensions[0] * dimensions[1] * dimensions[2];
  const estimatedBytes = totalVoxels * 4;
  if (
    !Number.isSafeInteger(totalVoxels) || totalVoxels <= 0 || totalVoxels > 0xffffffff ||
    !Number.isSafeInteger(estimatedBytes)
  ) {
    throw mlpBudgetError(
      `grid dimensions ${dimensions[0]}×${dimensions[1]}×${dimensions[2]} overflow safe allocation limits`,
    );
  }
  if (estimatedBytes > maxGridBytes) {
    throw new Error(
      `MLP grid allocation rejected: grid ${dimensions[0]}×${dimensions[1]}×${dimensions[2]} requires ` +
        `${(estimatedBytes / (1024 * 1024)).toFixed(2)} MiB, exceeding the byte budget of ` +
        `${(maxGridBytes / (1024 * 1024)).toFixed(2)} MiB. ${MLP_SHRINK_HINT} ` +
        'Narrow the selection or increase spacing and try again.',
    );
  }

  const activeCoords: number[] = [];
  const activeWeights: number[] = [];
  for (const a of atoms) {
    if (!Number.isFinite(a.x) || !Number.isFinite(a.y) || !Number.isFinite(a.z)) continue;
    const fi = mlpFiForAtom(a.resn, a.name ?? '', a.elem ?? (a.isHydrogen ? 'H' : undefined));
    if (fi === 0) continue;
    activeCoords.push(a.x, a.y, a.z);
    activeWeights.push(fi);
  }

  return {
    origin,
    spacing,
    dimensions,
    maxDistance,
    atomCount: activeWeights.length,
    coords: new Float64Array(activeCoords),
    weights: new Float64Array(activeWeights),
    totalVoxels,
    estimatedBytes,
  };
}

/**
 * Accumulate atom contributions for grid Z-planes in `[kStart, kEndExclusive)`.
 * Loop nesting and arithmetic match `computeMlpField` so per-voxel addition
 * order over atoms `0..atomCount-1` is identical.
 */
export function accumulateMlpZRange(
  values: Float32Array,
  coords: Float64Array,
  weights: Float64Array,
  atomCount: number,
  origin: readonly [number, number, number],
  dims: readonly [number, number, number],
  spacing: number,
  maxDistance: number,
  kStart: number,
  kEndExclusive: number,
): void {
  const [ox, oy, oz] = origin;
  const [nx, ny, nz] = dims;
  const maxD2 = maxDistance * maxDistance;
  const strideX = ny * nz;
  const atomLimit = Math.min(atomCount, Math.floor(coords.length / 3), weights.length);

  for (let a = 0; a < atomLimit; a++) {
    const ax = coords[a * 3]!;
    const ay = coords[a * 3 + 1]!;
    const az = coords[a * 3 + 2]!;
    const iMin = Math.max(0, Math.ceil((ax - maxDistance - ox) / spacing));
    const iMax = Math.min(nx - 1, Math.floor((ax + maxDistance - ox) / spacing));
    const jMin = Math.max(0, Math.ceil((ay - maxDistance - oy) / spacing));
    const jMax = Math.min(ny - 1, Math.floor((ay + maxDistance - oy) / spacing));
    const kMin = Math.max(kStart, Math.max(0, Math.ceil((az - maxDistance - oz) / spacing)));
    const kMax = Math.min(
      Math.min(nz - 1, Math.floor((az + maxDistance - oz) / spacing)),
      kEndExclusive - 1,
    );
    if (iMin > iMax || jMin > jMax || kMin > kMax) continue;
    const weight = 100 * weights[a]!;
    for (let i = iMin; i <= iMax; i++) {
      const dx = ox + i * spacing - ax;
      const dx2 = dx * dx;
      const xo = i * strideX;
      for (let j = jMin; j <= jMax; j++) {
        const dy = oy + j * spacing - ay;
        const dxy2 = dx2 + dy * dy;
        const xyo = xo + j * nz;
        for (let k = kMin; k <= kMax; k++) {
          const dz = oz + k * spacing - az;
          const d2 = dxy2 + dz * dz;
          if (d2 > maxD2) continue;
          values[xyo + k] += weight * Math.exp(-Math.sqrt(d2));
        }
      }
    }
  }
}

/** Default macrotask yield (MessageChannel avoids nested setTimeout 4ms clamping). */
export function defaultYieldControl(): Promise<void> {
  if (typeof MessageChannel !== 'undefined') {
    return new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
  }
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

export interface RunMlpFieldChunksOptions {
  onProgress?: (completed: number, total: number) => void;
  shouldCancel?: () => boolean;
  yieldControl?: () => Promise<void>;
  now?: () => number;
  sampleHeapBytes?: () => number | undefined;
}

function readHeapBytes(): number | undefined {
  const perf = globalThis.performance as
    | (Performance & { memory?: { usedJSHeapSize?: number } })
    | undefined;
  const used = perf?.memory?.usedJSHeapSize;
  return typeof used === 'number' && Number.isFinite(used) ? used : undefined;
}

/**
 * Cooperative chunked Z-slab computation. Throws `mlpCancelledError()` (name
 * `AbortError`) if `shouldCancel()` reports cancellation between chunks.
 */
export async function runMlpFieldChunks(
  job: Omit<MlpWorkerStartRequest, 'type'>,
  options: RunMlpFieldChunksOptions = {},
): Promise<{ field: MlpField; computeMs: number; peakHeapBytes?: number }> {
  const { jobId, coords, weights, origin, dims, spacing, maxDistance } = job;
  void jobId;
  const [nx, ny, nz] = dims;
  const totalVoxels = nx * ny * nz;
  const values = new Float32Array(totalVoxels);
  const atomCount = Math.min(Math.floor(coords.length / 3), weights.length);
  const yieldControl = options.yieldControl ?? defaultYieldControl;
  const now = options.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
  const sampleHeap = options.sampleHeapBytes ?? readHeapBytes;
  const chunkCount = Math.max(1, Math.min(nz, MLP_MAX_PROGRESS_CHUNKS));
  const zStep = Math.max(1, Math.ceil(nz / chunkCount));

  const t0 = now();
  let peakHeapBytes = sampleHeap();
  for (let z0 = 0; z0 < nz; z0 += zStep) {
    if (options.shouldCancel?.()) throw mlpCancelledError();
    const z1 = Math.min(nz, z0 + zStep);
    accumulateMlpZRange(
      values, coords, weights, atomCount, origin, dims, spacing, maxDistance, z0, z1,
    );
    options.onProgress?.(z1 * nx * ny, totalVoxels);
    const heap = sampleHeap();
    if (heap !== undefined && (peakHeapBytes === undefined || heap > peakHeapBytes)) {
      peakHeapBytes = heap;
    }
    await yieldControl();
  }
  if (options.shouldCancel?.()) throw mlpCancelledError();
  const computeMs = now() - t0;
  return {
    field: { origin: [origin[0], origin[1], origin[2]], spacing, dimensions: [nx, ny, nz], values },
    computeMs,
    ...(peakHeapBytes !== undefined ? { peakHeapBytes } : {}),
  };
}

export interface MlpWorkerControllerOptions {
  yieldControl?: () => Promise<void>;
  now?: () => number;
  sampleHeapBytes?: () => number | undefined;
}

/**
 * Pure message handler for the MLP worker protocol. Yields to the event loop
 * between Z-slab chunks so incoming `cancel` messages are processed promptly;
 * posts monotonic `progress` messages (bounded by `MLP_MAX_PROGRESS_CHUNKS + 1`)
 * and transfers the final `values.buffer` back on `done`.
 */
export function createMlpWorkerController(
  post: (message: MlpWorkerResponse, transfer?: Transferable[]) => void,
  options: MlpWorkerControllerOptions = {},
): (message: MlpWorkerRequest) => void {
  const cancelled = new Set<string>();
  const running = new Map<string, Promise<void>>();

  const runJob = async (request: MlpWorkerStartRequest): Promise<void> => {
    const { jobId } = request;
    try {
      const result = await runMlpFieldChunks(
        {
          jobId,
          coords: request.coords,
          weights: request.weights,
          origin: request.origin,
          dims: request.dims,
          spacing: request.spacing,
          maxDistance: request.maxDistance,
        },
        {
          shouldCancel: () => cancelled.has(jobId),
          onProgress: (completed, total) => {
            post({ type: 'progress', jobId, completed, total });
          },
          ...(options.yieldControl ? { yieldControl: options.yieldControl } : {}),
          ...(options.now ? { now: options.now } : {}),
          ...(options.sampleHeapBytes ? { sampleHeapBytes: options.sampleHeapBytes } : {}),
        },
      );
      if (cancelled.has(jobId)) {
        post({ type: 'error', jobId, message: 'MLP field computation was cancelled.', cancelled: true });
        return;
      }
      post(
        {
          type: 'done',
          jobId,
          values: result.field.values,
          origin: result.field.origin,
          dims: result.field.dimensions,
          spacing: result.field.spacing,
          computeMs: result.computeMs,
          ...(result.peakHeapBytes !== undefined ? { peakHeapBytes: result.peakHeapBytes } : {}),
        },
        [result.field.values.buffer],
      );
    } catch (err) {
      if (isMlpCancelledError(err) || cancelled.has(jobId)) {
        post({ type: 'error', jobId, message: 'MLP field computation was cancelled.', cancelled: true });
      } else {
        post({
          type: 'error',
          jobId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      cancelled.delete(jobId);
      running.delete(jobId);
    }
  };

  return (message: MlpWorkerRequest) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'cancel') {
      if (running.has(message.jobId)) cancelled.add(message.jobId);
      return;
    }
    if (message.type !== 'start' || typeof message.jobId !== 'string') return;
    const jobId = message.jobId;
    if (running.has(jobId)) return;
    const task = runJob(message);
    running.set(jobId, task);
  };
}
