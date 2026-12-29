/**
 * Precomputed grid samplers and bounded in-memory caches for electrostatic
 * potential surface coloring (PR-E4b).
 *
 * - Sampling is O(1) trilinear with clamp-to-node-extents outside behavior.
 * - `sampleClamped` uses the exact arithmetic order of domain `sampleTrilinear`
 *   with `outside: 'clamp'` so surface colors match reference probes bit-for-bit.
 * - No per-vertex allocations in the inner loop (keeps 100k vertices well under
 *   the 300 ms budget).
 * - Grids live ONLY in bounded memory (at most 4 grids in the LRU store, plus a
 *   small request-key index that stores keys, never grid values). Scene JSON and
 *   localStorage never carry multi-MB potential arrays.
 */
import type { ElectrostaticGridV1, Vec3 } from '@/domain/electrostatics';
import { canonicalJson, sha256Bytes, sha256Hex, validateElectrostaticGrid } from '@/domain/electrostatics';
import type { SurfaceColoringState } from '@/domain/surfaceColoring';
import { LEGACY_ES_PIN_OWNER, fieldRepository } from '@/graphics/fields/fieldRepository';

export interface PreparedGridSampler {
  readonly grid: ElectrostaticGridV1;
  readonly min: number;
  readonly max: number;
  readonly absmax: number;
  sampleClamped(x: number, y: number, z: number): number;
  /** Trilinear sample in node extents; outside the grid (beyond 1e-3 Å tolerance) returns NaN. */
  sample(x: number, y: number, z: number): number;
}

/** O(1) trilinear sampler with precomputed strides/origin/dimensions. */
export function createPreparedGridSampler(grid: ElectrostaticGridV1): PreparedGridSampler {
  const [nx, ny, nz] = grid.dimensions;
  const [ox, oy, oz] = grid.origin;
  const [sx, sy, sz] = grid.spacing;
  const values = grid.values as ArrayLike<number>;
  const strideX = ny * nz;
  const strideY = nz;
  const nx1 = nx - 1, ny1 = ny - 1, nz1 = nz - 1;
  const nx2 = Math.max(0, nx - 2);
  const ny2 = Math.max(0, ny - 2);
  const nz2 = Math.max(0, nz - 2);
  const maxExtentX = ox + nx1 * sx;
  const maxExtentY = oy + ny1 * sy;
  const maxExtentZ = oz + nz1 * sz;
  const TOL = 1e-3;

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (!Number.isFinite(min)) {
    min = 0;
    max = 0;
  }

  const interp = (x: number, y: number, z: number): number => {
    let fx = (x - ox) / sx;
    let fy = (y - oy) / sy;
    let fz = (z - oz) / sz;
    fx = Math.min(Math.max(fx, 0), nx1);
    fy = Math.min(Math.max(fy, 0), ny1);
    fz = Math.min(Math.max(fz, 0), nz1);

      let x0 = 0, x1 = 0, tx = 0;
      if (nx !== 1) {
        x0 = Math.min(Math.floor(fx), nx2);
        x1 = x0 + 1;
        tx = fx - x0;
      }
      let y0 = 0, y1 = 0, ty = 0;
      if (ny !== 1) {
        y0 = Math.min(Math.floor(fy), ny2);
        y1 = y0 + 1;
        ty = fy - y0;
      }
      let z0 = 0, z1 = 0, tz = 0;
      if (nz !== 1) {
        z0 = Math.min(Math.floor(fz), nz2);
        z1 = z0 + 1;
        tz = fz - z0;
      }

      const x0o = x0 * strideX, x1o = x1 * strideX;
      const y0o = y0 * strideY, y1o = y1 * strideY;

      const c000 = values[x0o + y0o + z0];
      const c001 = values[x0o + y0o + z1];
      const c010 = values[x0o + y1o + z0];
      const c011 = values[x0o + y1o + z1];
      const c100 = values[x1o + y0o + z0];
      const c101 = values[x1o + y0o + z1];
      const c110 = values[x1o + y1o + z0];
      const c111 = values[x1o + y1o + z1];

      const c00 = c000 * (1 - tx) + c100 * tx;
      const c01 = c001 * (1 - tx) + c101 * tx;
      const c10 = c010 * (1 - tx) + c110 * tx;
      const c11 = c011 * (1 - tx) + c111 * tx;
    const c0 = c00 * (1 - ty) + c10 * ty;
    const c1 = c01 * (1 - ty) + c11 * ty;
    return c0 * (1 - tz) + c1 * tz;
  };

  return {
    grid,
    min,
    max,
    absmax: Math.max(Math.abs(min), Math.abs(max)),
    sampleClamped: interp,
    sample(x: number, y: number, z: number): number {
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return NaN;
      if (
        x < ox - TOL || x > maxExtentX + TOL ||
        y < oy - TOL || y > maxExtentY + TOL ||
        z < oz - TOL || z > maxExtentZ + TOL
      ) {
        return NaN;
      }
      return interp(x, y, z);
    },
  };
}

/**
 * Content-addressed storage key for an electrostatic grid (metadata + SHA-256 of
 * every Float32 value, no stride sampling). Values are normalized to Float32
 * bytes so `number[]` (parsed DX) and `Float32Array` (fetched binary) produce
 * the same key. Pure (never memoized) so in-place value edits change the key.
 */
export function gridStorageKey(grid: ElectrostaticGridV1): string {
  const vals = grid.values;
  const bytes =
    vals instanceof Float32Array && vals.byteOffset % 4 === 0
      ? new Uint8Array(vals.buffer, vals.byteOffset, vals.byteLength)
      : new Uint8Array(new Float32Array(vals as ArrayLike<number>).buffer);
  return (
    'esg:' +
    sha256Hex(
      canonicalJson({
        cacheKey: grid.cacheKey,
        dimensions: [...grid.dimensions],
        origin: [...grid.origin],
        spacing: [...grid.spacing],
        structureFingerprint: grid.structureFingerprint,
        valuesSha256: sha256Bytes(bytes),
      }),
    )
  );
}

/**
 * Unified validation for binding an ES grid to domain `surfaceColoring`
 * electrostatics (memory hit, IndexedDB restore, Job recovery, and viewer
 * planning):
 * - grid passes `validateElectrostaticGrid` and, for `esg:` keys, content hash
 *   matches `fieldKey` (catches wrong cached values under an old key);
 * - source fingerprint (`structureFingerprint` on domain) matches grid's source
 *   fingerprint — never substituted with the target fingerprint;
 * - target fingerprint (`targetFingerprint` on domain, or current structure
 *   fingerprint when supplied) matches the structure the grid is mapped to.
 */
export function isEsGridValidForSurfaceColoring(
  grid: ElectrostaticGridV1,
  coloring: Extract<SurfaceColoringState, { kind: 'electrostatics' }>,
  currentTargetFingerprint?: string | null,
): boolean {
  try {
    validateElectrostaticGrid(grid);
  } catch {
    return false;
  }
  if (coloring.fieldKey.startsWith('esg:') && gridStorageKey(grid) !== coloring.fieldKey) {
    return false;
  }
  const sourceFp = typeof coloring.structureFingerprint === 'string' ? coloring.structureFingerprint : '';
  const domainTargetFp =
    typeof coloring.targetFingerprint === 'string' && coloring.targetFingerprint
      ? coloring.targetFingerprint
      : '';

  if (coloring.sourceKind === 'external-dx') {
    if (sourceFp && grid.structureFingerprint !== sourceFp) return false;
    if (!sourceFp && grid.structureFingerprint !== 'unassigned') return false;
    if (currentTargetFingerprint !== undefined) {
      if (currentTargetFingerprint === null) return false;
      if (domainTargetFp && currentTargetFingerprint !== domainTargetFp) return false;
    } else if (!domainTargetFp) {
      return false;
    }
    return true;
  }

  const gridSourceFp = grid.structureFingerprint;
  if (!gridSourceFp || gridSourceFp === 'unassigned') return false;
  if (sourceFp && sourceFp !== 'unassigned' && gridSourceFp !== sourceFp) return false;
  const expectedTarget = domainTargetFp || (sourceFp !== 'unassigned' ? sourceFp : '');
  if (currentTargetFingerprint !== undefined) {
    if (currentTargetFingerprint === null || currentTargetFingerprint !== gridSourceFp) return false;
    if (expectedTarget && currentTargetFingerprint !== expectedTarget) return false;
  } else if (expectedTarget && gridSourceFp !== expectedTarget) {
    return false;
  }
  return true;
}

export const MAX_ELECTROSTATIC_GRIDS = 4;

/**
 * Insertion-ordered Map LRU holding at most `maxSize` unpinned grids (plus any pinned grids).
 * Standalone instances keep their own local Map; the exported singleton `electrostaticGridStore`
 * delegates to `fieldRepository` so there is ONE in-memory grid cache and owner truth.
 */
export class ElectrostaticGridStore {
  private readonly entries = new Map<string, PreparedGridSampler>();
  readonly pinned: Set<string>;
  readonly maxSize: number;
  private readonly sharedBackend: boolean;

  constructor(maxSize: number = MAX_ELECTROSTATIC_GRIDS, sharedBackend = false) {
    this.maxSize = Math.max(1, Math.floor(maxSize));
    this.sharedBackend = sharedBackend;
    if (sharedBackend) {
      // Read-only live view over active (non-history/non-scene) ES ownership in FieldRepository.
      this.pinned = new Proxy(new Set<string>(), {
        get: (_target, prop) => {
          if (prop === 'has') return (key: string) => fieldRepository.isActivePinned(key);
          if (prop === 'size') return fieldRepository.getActivePinnedKeys('es').length;
          if (prop === 'values' || prop === 'keys' || prop === Symbol.iterator) {
            return () => fieldRepository.getActivePinnedKeys('es')[Symbol.iterator]();
          }
          if (prop === 'entries') {
            return () =>
              fieldRepository
                .getActivePinnedKeys('es')
                .map((k) => [k, k] as [string, string])[Symbol.iterator]();
          }
          return undefined;
        },
      }) as Set<string>;
    } else {
      this.pinned = new Set<string>();
    }
  }

  get size(): number {
    return this.sharedBackend ? fieldRepository.sizeForKind('es') : this.entries.size;
  }

  private evict(): void {
    while (this.entries.size > this.maxSize) {
      let oldest: string | undefined;
      for (const key of this.entries.keys()) {
        if (!this.pinned.has(key)) {
          oldest = key;
          break;
        }
      }
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  pin(fieldKey: string): void {
    if (this.sharedBackend) {
      fieldRepository.acquire(fieldKey, LEGACY_ES_PIN_OWNER);
      return;
    }
    if (this.entries.has(fieldKey)) this.pinned.add(fieldKey);
  }

  unpin(fieldKey: string): void {
    if (this.sharedBackend) {
      fieldRepository.release(fieldKey, LEGACY_ES_PIN_OWNER);
      return;
    }
    this.pinned.delete(fieldKey);
  }

  put(grid: ElectrostaticGridV1): string {
    if (this.sharedBackend) {
      return fieldRepository.register({ kind: 'es', grid, persist: false }).fieldKey;
    }
    const key = gridStorageKey(grid);
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, createPreparedGridSampler(grid));
    this.evict();
    return key;
  }

  /** Re-insert a grid under an already-known storage key (e.g. after IndexedDB restore). */
  putAs(fieldKey: string, grid: ElectrostaticGridV1): void {
    if (!fieldKey) return;
    if (this.sharedBackend) {
      fieldRepository.register({ kind: 'es', fieldKey, grid, persist: false });
      return;
    }
    if (this.entries.has(fieldKey)) this.entries.delete(fieldKey);
    this.entries.set(fieldKey, createPreparedGridSampler(grid));
    this.evict();
  }

  get(fieldKey: string): PreparedGridSampler | undefined {
    if (this.sharedBackend) return fieldRepository.peekSampler(fieldKey, true);
    const entry = this.entries.get(fieldKey);
    if (!entry) return undefined;
    this.entries.delete(fieldKey);
    this.entries.set(fieldKey, entry);
    return entry;
  }

  /** Non-mutating lookup used by theme factories and re-color paths. */
  peek(fieldKey: string): PreparedGridSampler | undefined {
    if (this.sharedBackend) return fieldRepository.peekSampler(fieldKey, false);
    return this.entries.get(fieldKey);
  }

  has(fieldKey: string): boolean {
    if (this.sharedBackend) return fieldRepository.has(fieldKey, 'es');
    return this.entries.has(fieldKey);
  }

  findByGridCacheKey(cacheKey: string): { fieldKey: string; entry: PreparedGridSampler } | undefined {
    if (this.sharedBackend) return fieldRepository.findEsByGridCacheKey(cacheKey);
    for (const [fieldKey, entry] of this.entries) {
      if (entry.grid.cacheKey === cacheKey) return { fieldKey, entry };
    }
    return undefined;
  }

  delete(fieldKey: string): boolean {
    if (this.sharedBackend) return fieldRepository.removeFromMemory('es', fieldKey);
    this.pinned.delete(fieldKey);
    return this.entries.delete(fieldKey);
  }

  /** Clears in-memory grids only (IndexedDB records are untouched). */
  clear(): void {
    if (this.sharedBackend) {
      fieldRepository.clearMemory({ kind: 'es' });
      return;
    }
    this.entries.clear();
    this.pinned.clear();
  }

  keys(): string[] {
    if (this.sharedBackend) return fieldRepository.listFieldKeys('es');
    return [...this.entries.keys()];
  }
}

/** Shared ES grid view backed by `fieldRepository` (single registry/cache authority). */
export const electrostaticGridStore = new ElectrostaticGridStore(MAX_ELECTROSTATIC_GRIDS, true);

export interface ElectrostaticRequestCacheInput {
  structureFingerprint: string;
  prepParams: Record<string, unknown>;
  solverParameters: Record<string, unknown>;
  solverVersion: string;
}

/** Key for user-parameter request cache: fingerprint + prep + solver params + solver version. */
export function electrostaticRequestCacheKey(input: ElectrostaticRequestCacheInput): string {
  return (
    'esreq:' +
    sha256Hex(
      canonicalJson({
        structureFingerprint: input.structureFingerprint,
        prepParams: input.prepParams,
        solverParameters: input.solverParameters,
        solverVersion: input.solverVersion,
      }),
    )
  );
}

interface RequestCacheRecord {
  fieldKey: string;
  gridCacheKey: string;
}

/** Bounded in-memory map from request key -> LRU grid fieldKey (stores no grid values). */
export class ElectrostaticRequestCache {
  private readonly map = new Map<string, RequestCacheRecord>();
  readonly maxSize: number;

  constructor(maxSize: number = MAX_ELECTROSTATIC_GRIDS) {
    this.maxSize = Math.max(1, Math.floor(maxSize));
  }

  get size(): number {
    return this.map.size;
  }

  lookup(requestKey: string, grids: ElectrostaticGridStore): PreparedGridSampler | undefined {
    const rec = this.map.get(requestKey);
    if (!rec) return undefined;
    const sampler = grids.peek(rec.fieldKey);
    if (
      !sampler ||
      sampler.grid.cacheKey !== rec.gridCacheKey ||
      (rec.fieldKey.startsWith('esg:') && gridStorageKey(sampler.grid) !== rec.fieldKey)
    ) {
      this.map.delete(requestKey);
      return undefined;
    }
    this.map.delete(requestKey);
    this.map.set(requestKey, rec);
    return sampler;
  }

  put(requestKey: string, fieldKey: string, gridCacheKey: string): void {
    if (this.map.has(requestKey)) this.map.delete(requestKey);
    this.map.set(requestKey, { fieldKey, gridCacheKey });
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

export const electrostaticRequestCache = new ElectrostaticRequestCache(MAX_ELECTROSTATIC_GRIDS);

export interface BoundingBox {
  min: Vec3;
  max: Vec3;
}

/** Node-extent bounding box of a grid in Angstrom. */
export function gridBoundingBox(grid: ElectrostaticGridV1): BoundingBox {
  const [ox, oy, oz] = grid.origin;
  const [nx, ny, nz] = grid.dimensions;
  const [sx, sy, sz] = grid.spacing;
  return {
    min: [ox, oy, oz],
    max: [ox + (nx - 1) * sx, oy + (ny - 1) * sy, oz + (nz - 1) * sz],
  };
}

export function atomsBoundingBox(atoms: readonly { x: number; y: number; z: number }[]): BoundingBox | null {
  if (!atoms.length) return null;
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const a of atoms) {
    if (a.x < min[0]) min[0] = a.x;
    if (a.y < min[1]) min[1] = a.y;
    if (a.z < min[2]) min[2] = a.z;
    if (a.x > max[0]) max[0] = a.x;
    if (a.y > max[1]) max[1] = a.y;
    if (a.z > max[2]) max[2] = a.z;
  }
  return { min, max };
}

/** Fraction of the structure bounding-box volume covered by the grid box. */
export function gridCoversBoxFraction(gridBox: BoundingBox, structureBox: BoundingBox | null): number {
  if (!structureBox) return 0;
  let volume = 1;
  let overlap = 1;
  for (let i = 0; i < 3; i++) {
    const extent = Math.max(1e-6, structureBox.max[i] - structureBox.min[i]);
    volume *= extent;
    const lo = Math.max(gridBox.min[i], structureBox.min[i]);
    const hi = Math.min(gridBox.max[i], structureBox.max[i]);
    overlap *= Math.max(0, hi - lo);
  }
  return volume > 0 ? Math.min(1, overlap / volume) : 0;
}
