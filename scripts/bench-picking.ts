/**
 * CPU pointer-picking benchmark for issue #34 (Mol* adapter screen projection).
 *
 * Run from the repository root with Node 22:
 *   ./node_modules/.bin/vite-node scripts/bench-picking.ts --label after --out /tmp/molstudio-picking-bench/results-after.json
 *
 * Real structures (large files cached in /tmp/molstudio-picking-bench, never committed):
 *   - medium: 4hhb PDB fixture (4,779 atoms)
 *   - >=100k: 7K00 mmCIF from RCSB (149,338 atoms, bacterial ribosome)
 *   - larger: 4WQU mmCIF from RCSB (310,038 atoms, Thermus thermophilus 70S ribosome + EF-G)
 *
 * Includes a permanent `referencePickInternal` replica of the original O(N) CPU
 * scan so A/B numbers never depend on keeping unoptimized production code.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Mat4 } from 'molstar/lib/mol-math/linear-algebra/3d/mat4.js';
import { Camera } from 'molstar/lib/mol-canvas3d/camera.js';
import { MolstarAdapter } from '../src/engine/molstarAdapter';
import { loadHeadlessStructure } from '../src/engine/molstarCore';
import type { AtomRecord } from '../src/domain/atoms';
import type { ViewerAtomHit, ViewerFoundAtom } from '../src/engine/types';

const WIDTH = 1440;
const HEIGHT = 900;
const CACHE_DIR = '/tmp/molstudio-picking-bench';

function argValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const SAMPLES = Number(argValue('--samples') ?? 500);
const WARMUP = Number(argValue('--warmup') ?? 60);
const OUT_PATH = argValue('--out');
const LABEL = argValue('--label') ?? 'run';

interface DatasetSpec {
  key: string;
  label: string;
  pdbId: string;
  format: 'pdb' | 'mmcif';
  file: string;
  url: string;
  sha256: string;
}

const DATASETS: DatasetSpec[] = [
  {
    key: 'medium',
    label: '4hhb (medium, repo PDB fixture)',
    pdbId: '4HBB',
    format: 'pdb',
    file: path.resolve(process.cwd(), 'tests/fixtures/selection/4hhb.pdb'),
    url: 'https://files.rcsb.org/download/4HBB.pdb',
    sha256: 'abf382e0fd84b53bd4c08b373d37c0d7fe9fbe1a9a9c3851b2f5f2fbbe627101',
  },
  {
    key: 'atoms-100k',
    label: '7K00 (>=100k, RCSB mmCIF)',
    pdbId: '7K00',
    format: 'mmcif',
    file: path.join(CACHE_DIR, '7K00.cif'),
    url: 'https://files.rcsb.org/download/7K00.cif',
    sha256: '147e624572f8fc2efaea6617ab99fb86843818bd8bfa08fbb9121fbd185e3897',
  },
  {
    key: 'large',
    label: '4WQU (larger, RCSB mmCIF)',
    pdbId: '4WQU',
    format: 'mmcif',
    file: path.join(CACHE_DIR, '4WQU.cif'),
    url: 'https://files.rcsb.org/download/4WQU.cif',
    sha256: 'd3d04529185c13aa6e353f47e99a26726edc8121d86613d80dd4efee3377d859',
  },
];

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function ensureFile(spec: DatasetSpec): Promise<Buffer> {
  fs.mkdirSync(path.dirname(spec.file), { recursive: true });
  if (!fs.existsSync(spec.file)) {
    console.error(`Downloading ${spec.url} -> ${spec.file}`);
    const res = await fetch(spec.url);
    if (!res.ok) throw new Error(`Failed to download ${spec.url}: HTTP ${res.status}`);
    fs.writeFileSync(spec.file, Buffer.from(await res.arrayBuffer()));
  }
  const buf = fs.readFileSync(spec.file);
  const digest = sha256(buf);
  if (digest !== spec.sha256) {
    throw new Error(`sha256 mismatch for ${spec.file}: expected ${spec.sha256}, got ${digest}`);
  }
  return buf;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Permanent reference: line-for-line replica of the pre-#34 O(N) pickInternal. */
function referencePickInternal(
  a: any,
  cssX: number,
  cssY: number,
  maxDistance: number,
  predicate?: (atom: AtomRecord) => boolean,
): ViewerFoundAtom | undefined {
  const frame = a.getProjectionFrame();
  let best: { hit: ViewerAtomHit; atom: AtomRecord; distance: number; depth: number } | undefined;
  for (const record of a.records.values()) {
    if (a.objectVisible.get(record.objectId) === false) continue;
    const visible = a.visibleKeySet(record.objectId);
    if (visible && visible.size === 0) continue;
    for (const atom of record.atoms) {
      if (predicate && !predicate(atom)) continue;
      if (visible && !visible.has(atom.key.replace(/#\d+$/, ''))) continue;
      const proj = frame
        ? a.projectPointWithFrame(frame, atom.x, atom.y, atom.z)
        : a.projectPoint(atom.x, atom.y, atom.z);
      if (!proj) continue;
      const dist = Math.hypot(proj.x - cssX, proj.y - cssY);
      if (dist > maxDistance) continue;
      if (
        !best ||
        dist < best.distance - 0.01 ||
        (Math.abs(dist - best.distance) <= 0.01 && proj.depth < best.depth)
      ) {
        best = {
          distance: dist,
          depth: proj.depth,
          atom,
          hit: {
            objectId: record.objectId,
            key: atom.key,
            cssX,
            cssY,
            atomX: proj.x,
            atomY: proj.y,
            depth: proj.depth,
          },
        };
      }
    }
  }
  if (!best) return undefined;
  return { hit: best.hit, atom: best.atom, distance: best.distance };
}

interface ProjectionPoint {
  x: number;
  y: number;
  depth: number;
}

interface BenchHarness {
  adapter: MolstarAdapter;
  projectionView: number[];
  projection: number[];
  view: number[];
  center: [number, number, number];
  dist: number;
  atomCount: number;
  projectCount: () => number;
  resetProjectCount: () => void;
  rotateCamera: (angle: number) => void;
  toCss: (x: number, y: number, z: number) => ProjectionPoint | undefined;
}

function makeHarness(
  atoms: AtomRecord[],
  structure: any,
  rawAtoms: any,
  posByKey: any,
  atomsByUnit: any,
  format: 'pdb' | 'mmcif',
  objectId: string,
): BenchHarness {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const a of atoms) {
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.y > maxY) maxY = a.y;
    if (a.z < minZ) minZ = a.z;
    if (a.z > maxZ) maxZ = a.z;
  }
  const center: [number, number, number] = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
  const radius = Math.max(1, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2);
  const dist = radius * 2.8;
  const near = Math.max(0.1, dist - radius * 2);
  const far = dist + radius * 3;
  const top = near * Math.tan((22.5 * Math.PI) / 180);
  const aspect = WIDTH / HEIGHT;
  const projection = Mat4.perspective(Mat4(), -top * aspect, top * aspect, top, -top, near, far) as unknown as number[];
  const view = Mat4.lookAt(Mat4(), [center[0], center[1], center[2] + dist], center, [0, 1, 0]) as unknown as number[];
  const projectionView = Mat4.mul(Mat4(), projection as any, view as any) as unknown as number[];
  const vp = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
  let projectCalls = 0;
  const cam: any = {
    viewport: vp,
    projectionView,
    projection,
    view,
    project(out: number[], point: number[]) {
      projectCalls++;
      return Camera.prototype.project.call(cam, out, point);
    },
  };
  const rect = { left: 0, top: 0, width: WIDTH, height: HEIGHT, right: WIDTH, bottom: HEIGHT };
  const canvas = { getBoundingClientRect: () => ({ ...rect }) };
  const container = {
    getBoundingClientRect: () => ({ ...rect }),
    querySelector: (sel: string) => (sel === 'canvas' ? canvas : null),
  };
  const adapter = new MolstarAdapter() as any;
  adapter.plugin = { canvas3d: { camera: cam } };
  adapter.container = container;
  adapter.records.set(objectId, {
    objectId,
    name: objectId,
    format,
    rootRef: `ms/bench/${objectId}`,
    createdRefs: [],
    structure,
    atoms,
    rawAtoms,
    posByKey,
    atomsByUnit,
  });
  adapter.objectVisible.set(objectId, true);

  return {
    adapter,
    projectionView,
    projection,
    view,
    center,
    dist,
    atomCount: atoms.length,
    projectCount: () => projectCalls,
    resetProjectCount: () => {
      projectCalls = 0;
    },
    rotateCamera(angle: number) {
      const eye: [number, number, number] = [
        center[0] + dist * Math.sin(angle),
        center[1] + dist * 0.2 * Math.sin(angle * 0.7),
        center[2] + dist * Math.cos(angle),
      ];
      Mat4.lookAt(view as any, eye, center, [0, 1, 0]);
      Mat4.mul(projectionView as any, projection as any, view as any);
    },
    toCss(x: number, y: number, z: number) {
      const out = [0, 0, 0, 0];
      Camera.prototype.project.call(cam, out, [x, y, z]);
      if (out[3] <= 0) return undefined;
      return {
        x: (out[0] - vp.x) * (WIDTH / vp.width),
        y: HEIGHT - (out[1] - vp.y) * (HEIGHT / vp.height),
        depth: out[2],
      };
    },
  };
}

function stats(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return {
    medianMs: round(s[Math.floor((n - 1) / 2)] ?? 0),
    p90Ms: round(s[Math.max(0, Math.ceil(n * 0.9) - 1)] ?? 0),
    p95Ms: round(s[Math.max(0, Math.ceil(n * 0.95) - 1)] ?? 0),
    meanMs: round(values.reduce((a, b) => a + b, 0) / n),
    minMs: round(s[0] ?? 0),
    maxMs: round(s[n - 1] ?? 0),
  };
}

interface MethodResult {
  medianMs: number;
  p90Ms: number;
  p95Ms: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
  projectCallsPerQuery: number;
}

function timeLoop<T>(
  h: BenchHarness,
  fn: (idx: number) => T,
  samples: number,
  warmup: number,
  beforeEach: ((idx: number) => void) | undefined,
  beforeCall: (() => void) | undefined,
): MethodResult {
  for (let i = 0; i < warmup; i++) {
    beforeEach?.(i);
    fn(i);
  }
  const durations: number[] = [];
  let projectTotal = 0;
  for (let i = warmup; i < warmup + samples; i++) {
    beforeEach?.(i);
    beforeCall?.();
    h.resetProjectCount();
    const t0 = performance.now();
    fn(i);
    durations.push(performance.now() - t0);
    projectTotal += h.projectCount();
  }
  return {
    ...stats(durations),
    projectCallsPerQuery: Math.round((projectTotal / samples) * 100) / 100,
  };
}

function runComparison<T>(
  h: BenchHarness,
  label: string,
  scenario: string,
  specKey: string,
  optFn: (idx: number) => T,
  refFn: (idx: number) => T,
  same: (a: T, b: T) => boolean,
  beforeEach: ((idx: number) => void) | undefined,
  beforeOptimized: (() => void) | undefined,
  report: any,
): void {
  const ref = timeLoop(h, refFn, SAMPLES, WARMUP, beforeEach, undefined);
  // Warm up optimized path on the same trajectory, then verify 25 samples and time it.
  for (let i = 0; i < WARMUP; i++) {
    beforeEach?.(i);
    beforeOptimized?.();
    optFn(i);
  }
  const durations: number[] = [];
  let projectTotal = 0;
  for (let i = WARMUP; i < WARMUP + SAMPLES; i++) {
    beforeEach?.(i);
    beforeOptimized?.();
    h.resetProjectCount();
    const t0 = performance.now();
    const got = optFn(i);
    durations.push(performance.now() - t0);
    projectTotal += h.projectCount();
    if (i - WARMUP < 25) {
      const expected = refFn(i);
      if (!same(got, expected)) {
        throw new Error(`${scenario} ${label} mismatch at sample ${i}: ${JSON.stringify(got)} vs ${JSON.stringify(expected)}`);
      }
    }
  }
  const opt: MethodResult = {
    ...stats(durations),
    projectCallsPerQuery: Math.round((projectTotal / SAMPLES) * 100) / 100,
  };
  report.scenarios.push(
    { structure: specKey, scenario, method: `${label} (reference O(N) scan)`, ...ref },
    { structure: specKey, scenario, method: `${label} (adapter)`, ...opt },
  );
  console.error(
    `${specKey} | ${scenario} | ${label}: median ${ref.medianMs} -> ${opt.medianMs} ms | p95 ${ref.p95Ms} -> ${opt.p95Ms} ms | cam.project/q ${ref.projectCallsPerQuery} -> ${opt.projectCallsPerQuery}`,
  );
}

const caPredicate = (atom: AtomRecord) => atom.isPolymer && atom.name === 'CA';
const sameFound = (a: ViewerFoundAtom | undefined, b: ViewerFoundAtom | undefined) =>
  !a || !b ? a === b : a.atom.key === b.atom.key && a.hit.objectId === b.hit.objectId && a.distance === b.distance && a.hit.atomX === b.hit.atomX && a.hit.atomY === b.hit.atomY && a.hit.depth === b.hit.depth;
const sameHit = (a: ViewerAtomHit | undefined, b: ViewerAtomHit | undefined) =>
  !a || !b ? a === b : a.key === b.key && a.objectId === b.objectId && a.atomX === b.atomX && a.atomY === b.atomY && a.depth === b.depth;

async function main() {
  const startedAt = new Date().toISOString();
  const molstarPkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'node_modules/molstar/package.json'), 'utf8'));
  const report: any = {
    label: LABEL,
    startedAt,
    finishedAt: null,
    environment: {
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCount: os.cpus().length,
      totalMemGB: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      molstar: molstarPkg.version,
      command: `./node_modules/.bin/vite-node scripts/bench-picking.ts --label ${LABEL} --out <path>`,
      warmup: WARMUP,
      samples: SAMPLES,
    },
    structures: [],
    scenarios: [] as any[],
  };

  console.error(`Benchmark ${LABEL}: Mol* ${molstarPkg.version}, warmup=${WARMUP}, samples=${SAMPLES}`);

  for (const spec of DATASETS) {
    const buf = await ensureFile(spec);
    const text = buf.toString('utf8');
    const parseStart = performance.now();
    const loaded = await loadHeadlessStructure(spec.pdbId, spec.format, text);
    const parseMs = Math.round(performance.now() - parseStart);
    const atoms = loaded.table.atoms;
    const caAtoms = atoms.filter(caPredicate);
    report.structures.push({
      key: spec.key,
      label: spec.label,
      pdbId: spec.pdbId,
      url: spec.url,
      sha256: spec.sha256,
      atomCount: atoms.length,
      caAtomCount: caAtoms.length,
      parseMs,
      source: spec.key === 'medium' ? 'repo fixture tests/fixtures/selection/4hhb.pdb (PDB 4HBB)' : 'real RCSB PDB entry downloaded from files.rcsb.org',
    });
    console.error(`Parsed ${spec.pdbId}: ${atoms.length} atoms (${caAtoms.length} CA) in ${parseMs}ms`);

    const h = makeHarness(atoms, loaded.structure, loaded.rawAtoms, loaded.posByKey, loaded.atomsByUnit, spec.format, spec.pdbId);
    const rand = mulberry32(0x34c0ffee ^ atoms.length);
    const totalQueries = WARMUP + SAMPLES + 10;
    const caQueries: Array<[number, number]> = [];
    const generalQueries: Array<[number, number]> = [];
    for (let i = 0; i < totalQueries; i++) {
      const ca = caAtoms[Math.floor(rand() * caAtoms.length)]!;
      const caP = h.toCss(ca.x, ca.y, ca.z);
      if (caP && rand() < 0.8) caQueries.push([caP.x + (rand() - 0.5) * 12, caP.y + (rand() - 0.5) * 12]);
      else caQueries.push([rand() * WIDTH, rand() * HEIGHT]);

      const any = atoms[Math.floor(rand() * atoms.length)]!;
      const anyP = h.toCss(any.x, any.y, any.z);
      if (anyP && rand() < 0.8) generalQueries.push([anyP.x + (rand() - 0.5) * 10, anyP.y + (rand() - 0.5) * 10]);
      else generalQueries.push([rand() * WIDTH, rand() * HEIGHT]);
    }

    const scenarios = [
      { name: 'stationary-camera', rotating: false, cold: false },
      { name: 'moving-camera', rotating: true, cold: false },
      { name: 'cold-start', rotating: false, cold: true },
    ];

    for (const sc of scenarios) {
      const beforeEach = sc.rotating ? (i: number) => h.rotateCamera(i * 0.0025) : undefined;
      const clearCache = sc.cold ? () => { (h.adapter as any).pickCache = new WeakMap(); } : undefined;

      runComparison(
        h,
        'findAtom(CA,24px)',
        sc.name,
        spec.key,
        (i) => {
          const q = caQueries[i]!;
          return h.adapter.findAtom({ cssX: q[0], cssY: q[1], maxDistance: 24, predicate: caPredicate });
        },
        (i) => {
          const q = caQueries[i]!;
          return referencePickInternal(h.adapter, q[0], q[1], 24, caPredicate);
        },
        sameFound,
        beforeEach,
        clearCache,
        report,
      );

      runComparison(
        h,
        'pickAtomAt(14px)',
        sc.name,
        spec.key,
        (i) => {
          const q = generalQueries[i]!;
          return h.adapter.pickAtomAt(q[0], q[1]);
        },
        (i) => {
          const q = generalQueries[i]!;
          return referencePickInternal(h.adapter, q[0], q[1], 14)?.hit;
        },
        sameHit,
        beforeEach,
        clearCache,
        report,
      );
    }

    (h.adapter as any).pickCache = new WeakMap();
    (h.adapter as any).records.clear();
  }

  report.finishedAt = new Date().toISOString();
  if (OUT_PATH) fs.writeFileSync(OUT_PATH, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
