/**
 * Shared 3D spatial index backed by Mol*'s `GridLookup3D` (typed-array buckets,
 * zero string-key allocations, pure math with no WebGL/DOM dependency).
 *
 * Replaces ad-hoc `Map<string, ...>` spatial grids across selection `within`,
 * covalent bond inference, Shrake–Rupley SASA, pocket search and closest-pair
 * distance measurements.
 */
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { getFastBoundary } from 'molstar/lib/mol-math/geometry/boundary.js';
import { GridLookup3D } from 'molstar/lib/mol-math/geometry/lookup3d/grid.js';
import type { PositionData } from 'molstar/lib/mol-math/geometry/common.js';
import type { Result } from 'molstar/lib/mol-math/geometry/lookup3d/common.js';
import { Vec3 } from 'molstar/lib/mol-math/linear-algebra.js';

export interface SpatialPoint {
  x: number;
  y: number;
  z: number;
}

export interface SpatialGrid {
  readonly count: number;
  /**
   * Transient Mol* lookup result for all points within `radius` Å of `(x, y, z)`.
   * Copy before issuing another query on the same grid.
   */
  find(x: number, y: number, z: number, radius: number): Result<number>;
  /** True iff at least one indexed point lies within `radius` Å of `(x, y, z)`. */
  check(x: number, y: number, z: number, radius: number): boolean;
  /**
   * Transient Mol* lookup result for up to `k` nearest points to `(x, y, z)`.
   * Copy before issuing another query on the same grid.
   */
  nearest(x: number, y: number, z: number, k?: number): Result<number>;
}

const EMPTY_RESULT: Result<number> = { count: 0, indices: [], squaredDistances: [] };

const EMPTY_GRID: SpatialGrid = {
  count: 0,
  find: () => EMPTY_RESULT,
  check: () => false,
  nearest: () => EMPTY_RESULT,
};

/**
 * Build a Mol* `GridLookup3D` over `points`.
 *
 * `cellSize` (Å) sets the uniform voxel width when provided; otherwise Mol*
 * picks an automatic cell count from the bounding box.
 */
export function buildSpatialGrid(
  points: ReadonlyArray<SpatialPoint>,
  cellSize?: number,
): SpatialGrid {
  const n = points.length;
  if (n === 0) return EMPTY_GRID;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = points[i]!;
    x[i] = p.x;
    y[i] = p.y;
    z[i] = p.z;
  }
  return buildSpatialGridFromArrays(x, y, z, n, cellSize);
}

/**
 * Build a Mol* `GridLookup3D` directly over coordinate arrays (zero intermediate
 * `{ x, y, z }` point objects). Same boundary/cell behavior as `buildSpatialGrid`.
 */
export function buildSpatialGridFromArrays(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  z: ArrayLike<number>,
  count: number,
  cellSize?: number,
): SpatialGrid {
  const n = count;
  if (n === 0) return EMPTY_GRID;
  const data: PositionData = {
    x,
    y,
    z,
    indices: OrderedSet.ofBounds(0, n),
  };
  const boundary = getFastBoundary(data);
  const cell =
    cellSize !== undefined && Number.isFinite(cellSize) && cellSize > 0
      ? Vec3.create(cellSize, cellSize, cellSize)
      : undefined;
  const lookup = GridLookup3D(data, boundary, cell);
  return {
    count: n,
    find(qx: number, qy: number, qz: number, radius: number) {
      return lookup.find(qx, qy, qz, radius);
    },
    check(qx: number, qy: number, qz: number, radius: number) {
      return lookup.check(qx, qy, qz, radius);
    },
    nearest(qx: number, qy: number, qz: number, k = 1) {
      return lookup.nearest(qx, qy, qz, k);
    },
  };
}

export interface SpatialGridCacheOptions {
  /** Byte budget for cached grids (default 256 MiB). */
  maxBytes?: number;
  /** Maximum number of cached grids (default 32). */
  maxEntries?: number;
}

export interface SpatialGridCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface SpatialGridCache {
  buildCached(points: ReadonlyArray<SpatialPoint>, cellSize?: number): SpatialGrid;
  clear(): void;
  stats(): SpatialGridCacheStats;
}

/**
 * Bounded LRU cache of `SpatialGrid` instances keyed by point-array identity and
 * normalized `cellSize`.
 *
 * Entries hold only a `WeakRef` to `points` (the grid itself owns its coordinate
 * copy, never the caller's atom array), so caching never keeps an edited or
 * unloaded `obj.atoms` array alive. Any query result is identical to a fresh
 * `buildSpatialGrid` because `GridLookup3D` only depends on coordinates and
 * `cellSize`. Pure cache: eviction never affects correctness.
 */
export function createSpatialGridCache(options: SpatialGridCacheOptions = {}): SpatialGridCache {
  const maxBytes = Math.max(1, options.maxBytes ?? 256 * 1024 * 1024);
  const maxEntries = Math.max(1, options.maxEntries ?? 32);
  let ids = new WeakMap<object, number>();
  let nextId = 1;
  interface Entry {
    grid: SpatialGrid;
    ref: WeakRef<ReadonlyArray<SpatialPoint>>;
    bytes: number;
  }
  let entries = new Map<string, Entry>();
  let totalBytes = 0;
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  const cellKey = (cellSize?: number): string =>
    cellSize !== undefined && Number.isFinite(cellSize) && cellSize > 0 ? String(cellSize) : 'auto';

  function buildCached(points: ReadonlyArray<SpatialPoint>, cellSize?: number): SpatialGrid {
    if (points.length === 0) return buildSpatialGrid(points, cellSize);
    let id = ids.get(points);
    if (id === undefined) {
      id = nextId++;
      ids.set(points, id);
    }
    const key = `${id}:${cellKey(cellSize)}`;
    const existing = entries.get(key);
    if (existing) {
      if (existing.ref.deref() === points) {
        hits++;
        entries.delete(key);
        entries.set(key, existing);
        return existing.grid;
      }
      // `points` was garbage-collected; drop its stale entry.
      totalBytes -= existing.bytes;
      entries.delete(key);
    }

    misses++;
    const grid = buildSpatialGrid(points, cellSize);
    const bytes = Math.max(65536, points.length * 128 + 65536);
    if (bytes > maxBytes) return grid;

    const entry: Entry = { grid, ref: new WeakRef(points), bytes };
    entries.set(key, entry);
    totalBytes += bytes;
    while (entries.size > 1 && (entries.size > maxEntries || totalBytes > maxBytes)) {
      const oldestKey = entries.keys().next().value as string | undefined;
      if (oldestKey === undefined || oldestKey === key) break;
      const oldest = entries.get(oldestKey)!;
      totalBytes -= oldest.bytes;
      entries.delete(oldestKey);
      evictions++;
    }
    return grid;
  }

  return {
    buildCached,
    clear() {
      entries = new Map();
      ids = new WeakMap();
      totalBytes = 0;
      hits = 0;
      misses = 0;
      evictions = 0;
    },
    stats() {
      return { entries: entries.size, bytes: totalBytes, hits, misses, evictions };
    },
  };
}

const defaultSpatialGridCache = createSpatialGridCache();

/** Build (or reuse from the shared bounded LRU cache) a grid over `points`. */
export function buildCachedSpatialGrid(
  points: ReadonlyArray<SpatialPoint>,
  cellSize?: number,
): SpatialGrid {
  return defaultSpatialGridCache.buildCached(points, cellSize);
}

/** Clear the shared spatial grid cache and reset its counters. */
export function clearSpatialGridCache(): void {
  defaultSpatialGridCache.clear();
}

/** Snapshot counters of the shared spatial grid cache. */
export function spatialGridCacheStats(): SpatialGridCacheStats {
  return defaultSpatialGridCache.stats();
}
