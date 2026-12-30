import { describe, expect, it } from 'vitest';
import {
  buildSpatialGrid,
  createSpatialGridCache,
  type SpatialPoint,
} from '@/domain/spatialGrid';

function makePoints(n: number, seed = 1): SpatialPoint[] {
  const pts: SpatialPoint[] = [];
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    const x = ((s % 1000) / 10) - 50;
    s = (s * 1664525 + 1013904223) >>> 0;
    const y = ((s % 1000) / 10) - 50;
    s = (s * 1664525 + 1013904223) >>> 0;
    const z = ((s % 1000) / 10) - 50;
    pts.push({ x, y, z });
  }
  return pts;
}

describe('createSpatialGridCache', () => {
  it('reuses grids for identical array identity + normalized cellSize and reports hits/misses', () => {
    const cache = createSpatialGridCache({ maxEntries: 8 });
    const pts = makePoints(50);
    const g1 = cache.buildCached(pts, 6);
    const g2 = cache.buildCached(pts, 6);
    expect(g2).toBe(g1);
    expect(cache.stats().hits).toBe(1);
    expect(cache.stats().misses).toBe(1);

    // Non-positive / non-finite cellSize all normalize to the 'auto' bucket.
    const auto1 = cache.buildCached(pts);
    const auto2 = cache.buildCached(pts, -4);
    const auto3 = cache.buildCached(pts, Number.NaN);
    expect(auto2).toBe(auto1);
    expect(auto3).toBe(auto1);
    expect(cache.buildCached(pts, 7)).not.toBe(g1);
    expect(cache.stats().entries).toBe(3);

    // A new array (even with identical values) is a different identity.
    const copy = pts.map((p) => ({ ...p }));
    expect(cache.buildCached(copy, 6)).not.toBe(g1);
  });

  it('evicts least-recently-used entries by entry count and refreshes recency on touch', () => {
    const cache = createSpatialGridCache({ maxEntries: 2 });
    const a = makePoints(10, 1);
    const b = makePoints(10, 2);
    const c = makePoints(10, 3);
    const ga = cache.buildCached(a, 5);
    cache.buildCached(b, 5);
    cache.buildCached(a, 5); // touch a -> b is oldest
    expect(cache.stats().entries).toBe(2);

    cache.buildCached(c, 5);
    const st = cache.stats();
    expect(st.entries).toBe(2);
    expect(st.evictions).toBe(1);

    // a and c still hit (same identity), b was evicted and rebuilds.
    expect(cache.buildCached(a, 5)).toBe(ga);
    expect(cache.buildCached(c, 5)).not.toBe(cache.buildCached(b, 5));
    expect(cache.stats().entries).toBe(2);
  });

  it('enforces byte budget and skips caching entries larger than maxBytes', () => {
    // Each array costs max(65536, n*128 + 65536) bytes -> 66816 for n = 10.
    const perEntry = 10 * 128 + 65536;
    const cache = createSpatialGridCache({ maxBytes: perEntry * 2 });
    const a = makePoints(10, 11);
    const b = makePoints(10, 22);
    const c = makePoints(10, 33);
    const ga = cache.buildCached(a, 5);
    cache.buildCached(b, 5);
    expect(cache.stats().bytes).toBe(perEntry * 2);
    cache.buildCached(c, 5);
    expect(cache.stats().entries).toBe(2);
    expect(cache.stats().bytes).toBe(perEntry * 2);
    expect(cache.stats().evictions).toBe(1);
    expect(cache.buildCached(a, 5)).not.toBe(ga); // 'a' was evicted

    const tiny = createSpatialGridCache({ maxBytes: 1000 });
    const g = tiny.buildCached(a, 5);
    expect(g.count).toBe(a.length);
    expect(g.find(0, 0, 0, 20).count).toBeGreaterThan(0);
    expect(tiny.stats().entries).toBe(0);
  });

  it('returns query results identical to uncached buildSpatialGrid and clears cleanly', () => {
    const cache = createSpatialGridCache();
    const pts = makePoints(400, 99);
    const cached = cache.buildCached(pts, 7);
    const fresh = buildSpatialGrid(pts, 7);
    const queries = makePoints(60, 1234);
    for (const q of queries) {
      for (const r of [2, 5, 12]) {
        const resA = cached.find(q.x, q.y, q.z, r);
        const aPairs = Array.from({ length: resA.count }, (_, k) => [resA.indices[k], resA.squaredDistances[k]]).sort(
          (p, q2) => Number(p[0]) - Number(q2[0]),
        );
        const resB = fresh.find(q.x, q.y, q.z, r);
        const bPairs = Array.from({ length: resB.count }, (_, k) => [resB.indices[k], resB.squaredDistances[k]]).sort(
          (p, q2) => Number(p[0]) - Number(q2[0]),
        );
        expect(aPairs).toEqual(bPairs);
      }
    }
    cache.clear();
    expect(cache.stats()).toEqual({ entries: 0, bytes: 0, hits: 0, misses: 0, evictions: 0 });
  });
});
