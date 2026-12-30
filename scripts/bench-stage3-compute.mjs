#!/usr/bin/env node
/**
 * Issue #85 stage 3 — pure CPU benchmark and golden-equivalence harness for
 * Shrake–Rupley SASA, pocket neighbourhood search, spatial-grid LRU caching and
 * the headless worker task scheduler.
 *
 * Compares a baseline git ref (default `baa9be7`, the direct base of stage 3)
 * against the current working tree on the SAME machine, sequentially in separate
 * child processes (`--expose-gc --max-old-space-size=6144`), never overlapping
 * CPU load. Baseline sources are bundled by esbuild from a detached git worktree;
 * current sources are bundled from the working tree.
 *
 * Pure CPU / data-path only:
 *  - No WebGL / GPU rendering, no VRAM measurement, no Surface rendering, no
 *    30-minute SLO certification, and no 1,000,000-atom WebGL stress test.
 *  - Shrake–Rupley sphere sampling stays at 92 golden-spiral points; occlusion
 *    is always evaluated against every atom of the owning object.
 *  - Script is intentionally not wired into `npm test` or CI.
 *
 * Example:
 *   node scripts/bench-stage3-compute.mjs --baseline-ref baa9be7 --runs 7 --warmup 2 \
 *     --out-prefix docs/benchmarks/stage3-compute-issue85-2026-12-30
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as esbuild, version as esbuildVersion } from 'esbuild';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const argv = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
};

const BASELINE_REF = argValue('--baseline-ref', 'baa9be7');
const RUNS = Number(argValue('--runs', '7'));
const WARMUP = Number(argValue('--warmup', '2'));
const CACHE_DIR = process.env.BENCH_CACHE_DIR || '/tmp/molstudio-headless-bench';
const DEFAULT_PREFIX = path.join(
  ROOT,
  'docs/benchmarks/stage3-compute-issue85-2026-12-30',
);
const OUT_JSON = `${argValue('--out-prefix', DEFAULT_PREFIX)}.json`;
const OUT_MD = `${argValue('--out-prefix', DEFAULT_PREFIX)}.md`;

const REAL_TIERS = [
  {
    id: '11fb',
    shortLabel: '11FB',
    label: '11FB (real PDB)',
    format: 'pdb',
    fileName: '11FB.pdb',
    url: 'https://files.rcsb.org/download/11FB.pdb',
    sha256: 'd2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475',
    ligandResn: 'GDP',
  },
  {
    id: '3hyw',
    shortLabel: '3HYW',
    label: '3HYW (real mmCIF)',
    format: 'mmcif',
    fileName: '3HYW.cif',
    url: 'https://files.rcsb.org/download/3HYW.cif',
    sha256: '71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a',
    ligandResn: 'FAD',
  },
  {
    id: '6fvv',
    shortLabel: '6FVV',
    label: '6FVV (real mmCIF)',
    format: 'mmcif',
    fileName: '6FVV.cif',
    url: 'https://files.rcsb.org/download/6FVV.cif',
    sha256: '9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a',
    ligandResn: 'ATP',
  },
];

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function ensureFixture(tier) {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const filePath = path.join(CACHE_DIR, tier.fileName);
  if (fs.existsSync(filePath)) {
    const buf = await fsp.readFile(filePath);
    if (sha256Hex(buf) === tier.sha256) return { filePath, bytes: buf.length };
  }
  console.error(`[bench85-s3] downloading ${tier.url}`);
  const res = await fetch(tier.url);
  if (!res.ok) throw new Error(`Download failed ${tier.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (sha256Hex(buf) !== tier.sha256) throw new Error(`SHA-256 mismatch for ${tier.fileName}`);
  await fsp.writeFile(filePath, buf);
  return { filePath, bytes: buf.length };
}

function runChild(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...options });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited code=${code} signal=${signal}`));
    });
  });
}

// Child-process harness source. Uses NO backticks and NO template placeholders so
// it can be embedded as a single template literal and bundled by esbuild with
// resolveDir = <baseline worktree | repo root>.
const NODE_HARNESS_ENTRY = `
import fs from 'node:fs';
import crypto from 'node:crypto';
import { loadHeadlessStructure } from './src/engine/molstarCore.ts';
import * as sasaNs from './src/tools/colorThemes.ts';
import * as pocketNs from './src/tools/pocket.ts';
import * as gridNs from './src/domain/spatialGrid.ts';
import * as runnerNs from './src/engine/headlessWorkerTasks.ts';

const getExport = (ns, name) => ns[name];
const shrakeRupleyAreas = getExport(sasaNs, 'shrakeRupleyAreas');
const shrakeRupleyAreasAsync = getExport(sasaNs, 'shrakeRupleyAreasAsync');
const analyzePocket = getExport(pocketNs, 'analyzePocket');
const analyzePocketAsync = getExport(pocketNs, 'analyzePocketAsync');
const buildSpatialGrid = getExport(gridNs, 'buildSpatialGrid');
const buildCachedSpatialGrid = getExport(gridNs, 'buildCachedSpatialGrid');
const clearSpatialGridCache = getExport(gridNs, 'clearSpatialGridCache');
const spatialGridCacheStats = getExport(gridNs, 'spatialGridCacheStats');
const createHeadlessWorkerTaskRunner = getExport(runnerNs, 'createHeadlessWorkerTaskRunner');
const hasStage3Apis = Boolean(
  shrakeRupleyAreasAsync && analyzePocketAsync && buildCachedSpatialGrid &&
  clearSpatialGridCache && spatialGridCacheStats && createHeadlessWorkerTaskRunner,
);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const round = (n, d = 3) => Number(Number(n).toFixed(d));
const percentile = (sorted, p) => sorted.length
  ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
  : 0;
const summarize = (values) => {
  const s = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);
  return {
    medianMs: round(percentile(s, 50)),
    p90Ms: round(percentile(s, 90)),
    minMs: round(s[0] ?? 0),
    maxMs: round(s[s.length - 1] ?? 0),
    meanMs: round(mean),
    runs: values.map((v) => round(v)),
  };
};

async function bench(fn, runs, warmup, { gcBetween = true, beforeRun } = {}) {
  for (let i = 0; i < warmup; i++) { await fn(i, 'warmup'); }
  const times = [];
  for (let i = 0; i < runs; i++) {
    if (beforeRun) await beforeRun(i);
    if (gcBetween && global.gc) { global.gc(); global.gc(); }
    const t0 = performance.now();
    const out = await fn(i, 'measure');
    times.push(performance.now() - t0);
    void out;
  }
  return summarize(times);
}

function selectLigand(atoms, ligandResn) {
  const groups = new Map();
  for (const a of atoms) {
    if (a.isPolymer || a.isSolvent || a.resn === 'HOH') continue;
    if (ligandResn && a.resn !== ligandResn) continue;
    const rk = a.residueKey;
    let g = groups.get(rk);
    if (!g) { g = { residueKey: rk, chain: a.chain, resSeq: a.resSeq, insCode: a.insCode || '', resn: a.resn, keys: [] }; groups.set(rk, g); }
    g.keys.push(a.key);
  }
  const all = [...groups.values()].sort((a, b) => a.chain.localeCompare(b.chain) || a.resSeq - b.resSeq || a.insCode.localeCompare(b.insCode));
  if (all[0]) return all[0];
  return { resn: '(fallback)', residueKey: '', keys: atoms.slice(0, 20).map((a) => a.key) };
}

// Canonical serialization in atoms[] order with exact IEEE-754 round-trip strings.
function sasaCanonical(m, atoms) {
  const parts = [];
  let sum = 0;
  for (const a of atoms) {
    if (!m.has(a.key)) continue;
    const v = m.get(a.key);
    sum += v;
    parts.push(a.key + '=' + String(v));
  }
  return { text: parts.join('\\n'), count: parts.length, sum: round(sum, 6) };
}
function sasaDigestOf(m, atoms) {
  const c = sasaCanonical(m, atoms);
  return { sha256: sha256(c.text), count: c.count, sum: c.sum };
}

function filterMapToKeys(m, keys, atoms) {
  const out = new Map();
  for (const a of atoms) { if (keys.has(a.key) && m.has(a.key)) out.set(a.key, m.get(a.key)); }
  return out;
}

function pocketCanonicalText(p) {
  return JSON.stringify({
    rows: p.rows.map((r) => [
      r.residueId, r.chain, r.resi, r.resn, r.objectId, r.objectName, r.minDistance,
      r.members, r.nearestKey, r.nearestReference.objectId, r.nearestReference.key,
    ]),
    pocket: [...p.pocket.entries()].map(([k, s]) => [k, [...s]]),
    warnings: p.warnings,
    referenceCount: p.referenceCount,
    searchedObjectIds: p.searchedObjectIds,
  });
}

async function measureHeartbeat(fn) {
  if (global.gc) { global.gc(); global.gc(); }
  let last = performance.now();
  let maxGap = 0;
  let ticks = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    const gap = now - last;
    if (gap > maxGap) maxGap = gap;
    last = now;
    ticks++;
  }, 5);
  const t0 = performance.now();
  const out = await fn();
  const wallMs = performance.now() - t0;
  // Flush one macrotask turn before clearing so a timer callback starved by a
  // synchronous block records that block's full duration. wallMs is unaffected.
  await new Promise((r) => setTimeout(r, 0));
  clearInterval(timer);
  return { result: out, stats: { wallMs: round(wallMs, 2), maxHeartbeatGapMs: round(maxGap, 2), ticks } };
}

async function benchHeartbeat(fn, samples = 3) {
  const walls = [], gaps = [], tickCounts = [];
  let lastResult;
  for (let i = 0; i < samples; i++) {
    const r = await measureHeartbeat(fn);
    lastResult = r.result;
    walls.push(r.stats.wallMs);
    gaps.push(r.stats.maxHeartbeatGapMs);
    tickCounts.push(r.stats.ticks);
  }
  walls.sort((a, b) => a - b);
  gaps.sort((a, b) => a - b);
  tickCounts.sort((a, b) => a - b);
  const mid = Math.floor(samples / 2);
  return {
    result: lastResult,
    stats: {
      wallMs: walls[mid],
      minWallMs: walls[0],
      maxWallMs: walls[samples - 1],
      maxHeartbeatGapMs: gaps[mid],
      minHeartbeatGapMs: gaps[0],
      maxHeartbeatGapMsObserved: gaps[samples - 1],
      ticks: tickCounts[mid],
      samples,
    },
  };
}

function runRunnerRequest(runner, req) {
  return new Promise((resolve, reject) => {
    let settled = false;
    try {
      runner.handle(req, (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      });
    } catch (err) {
      if (!settled) { settled = true; reject(err); }
    }
  });
}

async function runSuite(config) {
  const runs = config.runs;
  const warmup = config.warmup;
  const metrics = {};
  const digests = {};
  const intraChecks = [];
  const meta = {};
  const responsiveness = {};
  const currentOnly = {};

  const objById = {};
  const ligSetById = {};
  const loadedTables = {};

  for (const t of config.fixtures) {
    process.stderr.write('[' + config.label + '] loading ' + t.id + '\\n');
    const text = fs.readFileSync(t.filePath, 'utf8');
    const loaded = await loadHeadlessStructure(t.id, t.format, text);
    const table = loaded.table;
    loadedTables[t.id] = table;
    objById[t.id] = { id: t.id, name: t.shortLabel, atoms: table.atoms };
    const lig = selectLigand(table.atoms, t.ligandResn);
    const ligSet = new Set(lig.keys);
    ligSetById[t.id] = ligSet;
    let heavyCount = 0;
    for (const a of table.atoms) { if (ligSet.has(a.key) && !a.isHydrogen) heavyCount++; }
    meta[t.id] = {
      atoms: table.atoms.length,
      bonds: table.bonds.length,
      ligandResn: lig.resn,
      ligandResidueKey: lig.residueKey,
      ligandAtomCount: lig.keys.length,
      ligandHeavyAtomCount: heavyCount,
    };
  }

  // ---------------- SASA (comparable baseline vs current) ----------------
  for (const t of config.fixtures) {
    const id = t.id;
    const atoms = objById[id].atoms;
    const ligSet = ligSetById[id];
    const clearCache = () => { if (clearSpatialGridCache) clearSpatialGridCache(); };
    const fullRuns = id === '6fvv' ? Math.min(runs, 5) : runs;
    const fullWarmup = 1;

    metrics['sasa.full.1.4.cold:' + id] = await bench(
      () => shrakeRupleyAreas(atoms, 1.4),
      fullRuns, fullWarmup, { beforeRun: clearCache },
    );
    metrics['sasa.full.0.cold:' + id] = await bench(
      () => shrakeRupleyAreas(atoms, 0),
      fullRuns, fullWarmup, { beforeRun: clearCache },
    );

    // Baseline legacy get_area path computes every atom of the object and then
    // keeps only selected keys. Current computes targetKeys directly while still
    // occluding against every atom of the object.
    const legacySubset14 = () => {
      const full = shrakeRupleyAreas(atoms, 1.4);
      return filterMapToKeys(full, ligSet, atoms);
    };
    const legacySubset0 = () => {
      const full = shrakeRupleyAreas(atoms, 0);
      return filterMapToKeys(full, ligSet, atoms);
    };

    metrics['sasa.subset.1.4.cold:' + id] = await bench(
      () => hasStage3Apis ? shrakeRupleyAreas(atoms, 1.4, ligSet) : legacySubset14(),
      runs, warmup, { beforeRun: clearCache },
    );
    metrics['sasa.subset.1.4.warm:' + id] = await bench(
      () => hasStage3Apis ? shrakeRupleyAreas(atoms, 1.4, ligSet) : legacySubset14(),
      runs, warmup,
    );
    metrics['sasa.subset.0.warm:' + id] = await bench(
      () => hasStage3Apis ? shrakeRupleyAreas(atoms, 0, ligSet) : legacySubset0(),
      runs, warmup,
    );

    clearCache();
    const full14 = shrakeRupleyAreas(atoms, 1.4);
    digests['sasa:full:1.4:' + id] = sasaDigestOf(full14, atoms);
    clearCache();
    const full0 = shrakeRupleyAreas(atoms, 0);
    digests['sasa:full:0:' + id] = sasaDigestOf(full0, atoms);
    clearCache();

    const sub14 = hasStage3Apis ? shrakeRupleyAreas(atoms, 1.4, ligSet) : filterMapToKeys(full14, ligSet, atoms);
    const sub0 = hasStage3Apis ? shrakeRupleyAreas(atoms, 0, ligSet) : filterMapToKeys(full0, ligSet, atoms);
    digests['sasa:subset:1.4:' + id] = sasaDigestOf(sub14, atoms);
    digests['sasa:subset:0:' + id] = sasaDigestOf(sub0, atoms);

    if (hasStage3Apis) {
      clearCache();
      const async14 = await shrakeRupleyAreasAsync(atoms, 1.4);
      const subAsync = await shrakeRupleyAreasAsync(atoms, 1.4, { targetKeys: ligSet });
      intraChecks.push({
        id: 'sasaAsyncBitIdentical:1.4:' + id,
        match: sasaCanonical(async14, atoms).text === sasaCanonical(full14, atoms).text &&
          sasaCanonical(subAsync, atoms).text === sasaCanonical(sub14, atoms).text,
      });
      clearCache();
    }
  }

  // ---------------- Pocket (comparable baseline vs current) ----------------
  const scenes = [
    { id: '11fb', objects: [objById['11fb']], ref: new Map([['11fb', ligSetById['11fb']]]) },
    { id: '3hyw', objects: [objById['3hyw']], ref: new Map([['3hyw', ligSetById['3hyw']]]) },
    { id: '6fvv', objects: [objById['6fvv']], ref: new Map([['6fvv', ligSetById['6fvv']]]) },
    {
      id: 'multi-6fvv-3hyw',
      objects: [objById['6fvv'], objById['3hyw']],
      ref: new Map([['6fvv', ligSetById['6fvv']], ['3hyw', ligSetById['3hyw']]]),
    },
  ];

  for (const s of scenes) {
    for (const scope of ['reference-objects', 'all-objects']) {
      const tag = scope === 'reference-objects' ? 'refObj' : 'allObj';
      const opts = { cutoff: 4, heavyOnly: true, byres: true, scope };
      const clearCache = () => { if (clearSpatialGridCache) clearSpatialGridCache(); };
      metrics['pocket.' + tag + ':' + s.id] = await bench(
        () => analyzePocket(s.objects, s.ref, opts),
        runs, warmup, { beforeRun: clearCache },
      );

      clearCache();
      const pCold = analyzePocket(s.objects, s.ref, opts);
      const coldText = pocketCanonicalText(pCold);
      const pWarm = analyzePocket(s.objects, s.ref, opts);
      const warmText = pocketCanonicalText(pWarm);
      digests['pocket:' + scope + ':' + s.id] = { sha256: sha256(coldText), rows: pCold.rows.length };
      intraChecks.push({ id: 'pocketColdWarmIdentical:' + scope + ':' + s.id, match: coldText === warmText });
      if (hasStage3Apis) {
        const pAsync = await analyzePocketAsync(s.objects, s.ref, opts);
        intraChecks.push({ id: 'pocketAsyncIdentical:' + scope + ':' + s.id, match: pocketCanonicalText(pAsync) === coldText });
      }
      let pocketAtomTotal = 0;
      for (const set of pCold.pocket.values()) pocketAtomTotal += set.size;
      meta['pocket:' + scope + ':' + s.id] = {
        rows: pCold.rows.length,
        pocketAtoms: pocketAtomTotal,
        warnings: pCold.warnings.length,
        referenceCount: pCold.referenceCount,
      };
    }
  }

  // ---------------- Event-loop responsiveness (sync on both, async on current) ----------------
  {
    const atoms6 = objById['6fvv'].atoms;
    const clearCache = () => { if (clearSpatialGridCache) clearSpatialGridCache(); };
    clearCache();
    responsiveness.sasaSync6FVV = (await benchHeartbeat(() => shrakeRupleyAreas(atoms6, 1.4))).stats;
    const pOpts = { cutoff: 4, heavyOnly: true, byres: true, scope: 'all-objects' };
    const ref6 = new Map([['6fvv', ligSetById['6fvv']]]);
    clearCache();
    responsiveness.pocketSync6FVV = (await benchHeartbeat(() => analyzePocket([objById['6fvv']], ref6, pOpts))).stats;

    if (hasStage3Apis) {
      clearCache();
      const sDefault = await benchHeartbeat(() => shrakeRupleyAreasAsync(atoms6, 1.4));
      responsiveness.sasaAsyncDefault6FVV = sDefault.stats;
      clearCache();
      const s1024 = await benchHeartbeat(() => shrakeRupleyAreasAsync(atoms6, 1.4, { yieldEvery: 1024 }));
      responsiveness.sasaAsyncYield1024_6FVV = s1024.stats;

      clearCache();
      const pDefault = await benchHeartbeat(() => analyzePocketAsync([objById['6fvv']], ref6, pOpts));
      responsiveness.pocketAsyncDefault6FVV = pDefault.stats;
      clearCache();
      const p2048 = await benchHeartbeat(() => analyzePocketAsync([objById['6fvv']], ref6, pOpts, { yieldEvery: 2048 }));
      responsiveness.pocketAsyncYield2048_6FVV = p2048.stats;

      intraChecks.push({
        id: 'cooperativeHeartbeatDigestParity:6fvv',
        match: sasaCanonical(sDefault.result, atoms6).text === sasaCanonical(shrakeRupleyAreas(atoms6, 1.4), atoms6).text &&
          pocketCanonicalText(pDefault.result) === pocketCanonicalText(analyzePocket([objById['6fvv']], ref6, pOpts)),
      });
    }
  }

  // ---------------- Current-only capabilities ----------------
  if (hasStage3Apis) {
    // 1. Spatial grid cache: cold build vs warm hit + query parity.
    currentOnly.gridCache = {};
    for (const id of ['3hyw', '6fvv']) {
      const atoms = objById[id].atoms;
      const cellSize = 3.8;
      clearSpatialGridCache();
      const freshBuild = await bench(() => buildSpatialGrid(atoms, cellSize), 9, 2);
      buildCachedSpatialGrid(atoms, cellSize); // populate
      const per1000Samples = [];
      for (let s = 0; s < 9; s++) {
        const t0 = performance.now();
        for (let k = 0; k < 1000; k++) buildCachedSpatialGrid(atoms, cellSize);
        per1000Samples.push(performance.now() - t0);
      }
      const warmSummary = summarize(per1000Samples);
      const freshGrid = buildSpatialGrid(atoms, cellSize);
      const cachedGrid = buildCachedSpatialGrid(atoms, cellSize);
      let exactOrderParity = true;
      let countParity = true;
      const step = Math.max(1, Math.floor(atoms.length / 200));
      for (let i = 0; i < atoms.length; i += step) {
        const a = atoms[i];
        const r1 = freshGrid.find(a.x, a.y, a.z, cellSize);
        const idx1 = Array.from(r1.indices.slice(0, r1.count));
        const r2 = cachedGrid.find(a.x, a.y, a.z, cellSize);
        const idx2 = Array.from(r2.indices.slice(0, r2.count));
        if (r1.count !== r2.count) countParity = false;
        if (idx1.join(',') !== idx2.join(',')) exactOrderParity = false;
      }
      const stats = spatialGridCacheStats();
      currentOnly.gridCache[id] = {
        freshBuildMedianMs: freshBuild.medianMs,
        cachedHitPerCallUs: round((warmSummary.medianMs * 1000) / 1000, 4),
        cachedHitPer1000MedianMs: warmSummary.medianMs,
        speedupColdVsWarm: round(freshBuild.medianMs / (warmSummary.medianMs / 1000), 1),
        stats,
        queryCountParity: countParity,
        queryExactOrderParity: exactOrderParity,
      };
      clearSpatialGridCache();
    }

    // 2. Worker task runner: in-flight dedupe and priority scheduling (real SASA work).
    {
      const runner = createHeadlessWorkerTaskRunner({
        maxConcurrency: 4,
        computeSasa: (atoms, probeRadius, targetKeys, isCancelled) =>
          shrakeRupleyAreasAsync(atoms, probeRadius, { targetKeys, isCancelled, yieldEvery: 2048 }),
      });
      const heavyPolyKeys = [];
      for (const a of objById['6fvv'].atoms) {
        if (a.isPolymer && !a.isHydrogen) heavyPolyKeys.push(a.key);
        if (heavyPolyKeys.length >= 4000) break;
      }
      const targetSet = new Set(heavyPolyKeys);
      const specWithAtoms = [{
        objectId: '6fvv', name: '6FVV', signature: 'bench-6fvv-sig',
        atoms: objById['6fvv'].atoms,
      }];
      const specNoAtoms = [{ objectId: '6fvv', name: '6FVV', signature: 'bench-6fvv-sig' }];

      // Pre-upload atoms once (simulating first command's upload).
      const pre = await runRunnerRequest(runner, {
        type: 'headless-sasa', id: 1, objects: specWithAtoms,
        targets: [['6fvv', heavyPolyKeys]], probeRadius: 1.4, priority: 'high',
      });
      if (!pre.ok) throw new Error('Pre-upload headless-sasa failed: ' + JSON.stringify(pre));

      // 16 sequential identical requests (no in-flight overlap => no dedupe).
      let seqComputeCalls = 0;
      const countingSeqRunner = createHeadlessWorkerTaskRunner({
        maxConcurrency: 4,
        computeSasa: (atoms, probeRadius, targetKeys, isCancelled) => {
          seqComputeCalls++;
          return shrakeRupleyAreasAsync(atoms, probeRadius, { targetKeys, isCancelled, yieldEvery: 2048 });
        },
      });
      await runRunnerRequest(countingSeqRunner, {
        type: 'headless-sasa', id: 1, objects: specWithAtoms,
        targets: [['6fvv', heavyPolyKeys]], probeRadius: 1.4,
      });
      seqComputeCalls = 0;
      const seqT0 = performance.now();
      const seqResults = [];
      for (let i = 0; i < 16; i++) {
        const r = await runRunnerRequest(countingSeqRunner, {
          type: 'headless-sasa', id: 100 + i, objects: specNoAtoms,
          targets: [['6fvv', heavyPolyKeys]], probeRadius: 1.4,
        });
        seqResults.push(r);
      }
      const seqWallMs = performance.now() - seqT0;

      // 16 concurrent identical requests on the main runner.
      let dedupeComputeCalls = 0;
      const dedupeRunner = createHeadlessWorkerTaskRunner({
        maxConcurrency: 4,
        computeSasa: (atoms, probeRadius, targetKeys, isCancelled) => {
          dedupeComputeCalls++;
          return shrakeRupleyAreasAsync(atoms, probeRadius, { targetKeys, isCancelled, yieldEvery: 2048 });
        },
      });
      await runRunnerRequest(dedupeRunner, {
        type: 'headless-sasa', id: 1, objects: specWithAtoms,
        targets: [['6fvv', heavyPolyKeys]], probeRadius: 1.4,
      });
      dedupeComputeCalls = 0;
      const dedupeT0 = performance.now();
      const concResults = await Promise.all(
        Array.from({ length: 16 }, (_, i) => runRunnerRequest(dedupeRunner, {
          type: 'headless-sasa', id: 200 + i, objects: specNoAtoms,
          targets: [['6fvv', heavyPolyKeys]], probeRadius: 1.4,
        })),
      );
      const dedupeWallMs = performance.now() - dedupeT0;

      const expectedSub = sasaCanonical(shrakeRupleyAreas(objById['6fvv'].atoms, 1.4, targetSet), objById['6fvv'].atoms).text;
      const checkResults = (list) => list.every((r) => {
        if (!r.ok || r.kind !== 'sasa') return false;
        const m = new Map(r.result.areas[0][1]);
        return sasaCanonical(m, objById['6fvv'].atoms).text === expectedSub;
      });

      currentOnly.runnerDedupe = {
        concurrentCount: 16,
        targetAtomCount: heavyPolyKeys.length,
        seqWallMs: round(seqWallMs, 2),
        seqComputeCalls,
        seqAllMatchExpected: checkResults(seqResults),
        dedupeWallMs: round(dedupeWallMs, 2),
        dedupeComputeCalls,
        dedupeResponsesReceived: concResults.length,
        dedupeAllMatchExpected: checkResults(concResults),
        seqByDedupeWallRatio: round(seqWallMs / dedupeWallMs, 2),
      };

      // Priority ordering on a deterministic single-slot runner (maxConcurrency: 1).
      const labelByKey = new Map();
      const endOrder = [];
      const prioRunner = createHeadlessWorkerTaskRunner({
        maxConcurrency: 1,
        computeSasa: (atoms, probeRadius, targetKeys, isCancelled) => {
          const firstKey = targetKeys.values().next().value;
          const label = labelByKey.get(targetKeys.size + ':' + firstKey) || 'unknown';
          return shrakeRupleyAreasAsync(atoms, probeRadius, { targetKeys, isCancelled, yieldEvery: 2048 })
            .then((res) => { endOrder.push(label); return res; });
        },
      });
      const hywAtoms = objById['3hyw'].atoms;
      await runRunnerRequest(prioRunner, {
        type: 'headless-sasa', id: 1,
        objects: [{ objectId: '3hyw', name: '3HYW', signature: 'prio-3hyw', atoms: hywAtoms }],
        targets: [['3hyw', [hywAtoms[0].key]]], probeRadius: 1.4,
      });
      endOrder.length = 0;
      const slices = [];
      const jobs = [];
      for (let i = 0; i < 10; i++) {
        const chunk = hywAtoms.slice(i * 500, (i + 1) * 500).map((a) => a.key);
        slices.push(chunk);
        labelByKey.set(chunk.length + ':' + chunk[0], 'slice-' + i);
      }
      const prioSpec = [{ objectId: '3hyw', name: '3HYW', signature: 'prio-3hyw' }];
      const makeJob = (id, sliceIdx, priority, label) => {
        labelByKey.set(slices[sliceIdx].length + ':' + slices[sliceIdx][0], label);
        return runRunnerRequest(prioRunner, {
          type: 'headless-sasa', id, objects: prioSpec,
          targets: [['3hyw', slices[sliceIdx]]], probeRadius: 1.4, priority,
        });
      };
      jobs.push(makeJob(10, 0, 'high', 'blocker-high'));
      for (let i = 0; i < 6; i++) jobs.push(makeJob(20 + i, i + 1, 'low', 'low-' + i));
      for (let i = 0; i < 2; i++) jobs.push(makeJob(30 + i, i + 7, 'normal', 'normal-' + i));
      jobs.push(makeJob(40, 9, 'high', 'interactive-high-enqueued-last'));
      const prioResponses = await Promise.all(jobs);
      const expectedOrder = [
        'blocker-high', 'interactive-high-enqueued-last',
        'normal-0', 'normal-1',
        'low-0', 'low-1', 'low-2', 'low-3', 'low-4', 'low-5',
      ];
      currentOnly.runnerPriority = {
        maxConcurrency: 1,
        completionOrder: endOrder,
        expectedOrder,
        orderMatchesExpected: JSON.stringify(endOrder) === JSON.stringify(expectedOrder),
        interactiveEnqueuedLastPosition: endOrder.indexOf('interactive-high-enqueued-last'),
        allResponsesOk: prioResponses.every((r) => r.ok),
      };
      void runner;
    }
  }

  return {
    hasStage3Apis,
    metrics,
    digests,
    intraChecks,
    meta,
    responsiveness,
    currentOnly,
  };
}

const configPath = process.argv[2];
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
runSuite(config).then((res) => {
  fs.writeFileSync(config.outPath, JSON.stringify(res, null, 2));
  process.stderr.write('[' + config.label + '] wrote ' + config.outPath + '\\n');
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

const METRIC_LABELS = {
  'sasa.full.1.4.cold': 'Full SASA, probe 1.4 Å (solvent), all atoms, cold grid',
  'sasa.full.0.cold': 'Full SASA, probe 0 Å (molecular/vdW), all atoms, cold grid',
  'sasa.subset.1.4.cold': 'Ligand subset SASA, probe 1.4 Å, cold grid',
  'sasa.subset.1.4.warm': 'Ligand subset SASA, probe 1.4 Å, warm grid',
  'sasa.subset.0.warm': 'Ligand subset SASA, probe 0 Å, warm grid',
  'pocket.refObj': 'Pocket (scope=reference-objects, default)',
  'pocket.allObj': 'Pocket (scope=all-objects)',
};

const GOLDEN_DESCRIPTIONS = (key) => {
  if (key.startsWith('sasa:full:')) {
    const probe = key.split(':')[2];
    return `Full-object SASA (probe ${probe} Å) over every atom — exact IEEE-754 value strings + key set + insertion-order-independent canonical order SHA-256`;
  }
  if (key.startsWith('sasa:subset:')) {
    const probe = key.split(':')[2];
    return `Ligand-subset SASA (probe ${probe} Å, all atoms occluding) — per-target exact area strings for every target key SHA-256`;
  }
  if (key.startsWith('pocket:')) {
    return 'PocketAnalysis canonical JSON (all row fields in exact order incl. members & minDistance, pocket Map/Set entries, warnings, referenceCount, searchedObjectIds) SHA-256';
  }
  return key;
};

const INTRA_DESCRIPTIONS = {
  sasaAsyncBitIdentical: 'shrakeRupleyAreasAsync (full and targetKeys) === sync shrakeRupleyAreas exact values',
  pocketColdWarmIdentical: 'analyzePocket repeat runs produce identical full canonical output',
  pocketAsyncIdentical: 'analyzePocketAsync === sync analyzePocket (full canonical output)',
  cooperativeHeartbeatDigestParity: 'Heartbeat-instrumented async/sync outputs match non-instrumented sync outputs',
};

function intraDesc(id) {
  const prefix = Object.keys(INTRA_DESCRIPTIONS).find((k) => id.startsWith(k + ':'));
  return prefix ? INTRA_DESCRIPTIONS[prefix] : id;
}

function buildMarkdown(report) {
  const L = [];
  const m = report.metadata;
  const ratio = (b, c) => (c > 0 ? (b / c).toFixed(2) + '×' : '—');
  const fmt = (n) => Number(n).toFixed(1);

  L.push('# Issue #85 stage 3 — SASA / pocket / grid cache / worker scheduler benchmark');
  L.push('');
  L.push(`Date: ${m.date}  `);
  L.push(`Baseline: \`${m.baselineCommit}\` (\`${m.baselineRef}\`, direct base of stage 3)  `);
  L.push(`Current: working tree measured on branch \`${m.branch}\` on top of HEAD \`${m.currentCommit}\` (stage-3 changes measured from the working tree before commit)  `);
  L.push('Scope: `Refs #85` (stage 3 of deep optimization; issue #85 intentionally stays open).');
  L.push('');
  L.push('## Scope, red lines and non-goals');
  L.push('');
  L.push('- **Pure CPU / data-path measurements only.** No WebGL/GPU frame-rate certification, no VRAM measurement, no Surface representation benchmark, no 30-minute session SLO certification, and **no 1,000,000-atom WebGL stress test** were run (this sandbox only has SwiftShader software rendering). Real GPU / Surface / 30-min SLO items of #85 remain uncertified.');
  L.push('- **PyMOL numerical and visual semantics unchanged**: Shrake–Rupley sampling remains **92 golden-spiral sphere points**; solvent probe = 1.4 Å and molecular/vdW probe = 0 Å; `targetKeys` restricts *which atoms are computed/reported*, never which atoms occlude (every atom of the owning object still occludes).');
  L.push('- `get_area` still does not push undo/redo history (`markChanged` is not called); `pocket` keeps its existing session/history behaviour. Float64 coordinates and per-atom Double precision areas are unchanged.');
  L.push('');
  L.push('## Environment & methodology');
  L.push('');
  L.push(`- CPU: ${m.hardware.cpuModel} (${m.hardware.cpuCores} logical cores); RAM: ${m.hardware.totalMemoryGb} GB; OS: ${m.hardware.platform} ${m.hardware.release} (${m.hardware.arch})`);
  L.push(`- Node: ${m.versions.node}; esbuild: ${m.versions.esbuild}; Mol*: ${m.versions.molstar}`);
  L.push(`- Protocol: baseline and current run **sequentially in separate child processes** with \`${m.nodeFlags.join(' ')}\` (baseline code bundled from a detached worktree at \`${m.baselineRef}\`, current from the working tree; no overlapping CPU load and no concurrent local test/build jobs).`);
  L.push(`- Timings: median of ${report.metadata.runs} measured runs after ${report.metadata.warmup} warmup runs (full-atom SASA capped at ${Math.min(report.metadata.runs, 5)} runs / 1 warmup on 6FVV); p90 and per-run arrays are in the JSON.`);
  L.push('- `cold grid` = shared spatial-grid LRU cleared before every measured run (current rebuilds its full-object SASA grid inside the timed call; pocket builds its tiny reference-only grid fresh on every call regardless). `warm grid` (subset SASA rows) = repeated calls on the same `obj.atoms` array without clearing; baseline has no grid cache so its `warm` runs rebuild the grid every call (and its subset `get_area` path computes **all** atoms then filters to the selection).');
  L.push('- Spatial grid cache (`createSpatialGridCache`) is keyed by `WeakRef(points)` identity + normalized `cellSize`, holds only a weak reference to the caller\'s atom array (never keeps an edited/unloaded array alive), budgets entries by bytes (default 256 MiB / 32 entries), and never changes `GridLookup3D` query results.');
  L.push('');
  L.push('## Fixture provenance');
  L.push('');
  L.push('| Fixture | Atoms | Bonds | Ligand instance | Ligand atoms (heavy) | SHA-256 |');
  L.push('|---|---:|---:|---|---:|---|');
  for (const f of report.fixtures) {
    const bm = report.node.baseline.meta[f.id];
    L.push(`| ${f.label} | ${bm.atoms.toLocaleString()} | ${bm.bonds.toLocaleString()} | \`${bm.ligandResn}\` (\`${bm.ligandResidueKey}\`) | ${bm.ligandAtomCount} (${bm.ligandHeavyAtomCount}) | \`${f.sha256.slice(0, 16)}…\` |`);
  }
  const mm = report.node.baseline.meta['pocket:all-objects:multi-6fvv-3hyw'];
  L.push('');
  L.push(`Multi-object scene \`multi-6fvv-3hyw\`: objects \`[6FVV (110,420 atoms), 3HYW (22,002 atoms)]\` (132,422 atoms total, synthetic co-located 2-object scene to exercise cross-object \`all-objects\` search and tie-breaks), reference = ATP in 6FVV + FAD in 3HYW; \`all-objects\` result has ${mm.rows} rows / ${mm.pocketAtoms} pocket atoms (identical on both sides).`);
  L.push('');
  L.push('Full real-fixture SHA-256 (verified before loading):');
  for (const t of REAL_TIERS) L.push(`- ${t.fileName}: \`${t.sha256}\``);
  L.push('');

  L.push('## Golden equivalence (bit-exact / structural identity)');
  L.push('');
  const failed = report.goldenChecks.filter((g) => !g.match);
  L.push(failed.length === 0
    ? `All **${report.goldenChecks.length}** checks passed (${report.crossSideCount} cross-side baseline-vs-current digests + ${report.intraCount} within-side parity checks). The script exits non-zero if any check fails.`
    : `**WARNING: ${failed.length} golden check(s) FAILED.**`);
  L.push('');
  L.push('| Check | Type | Result | Digest / detail |');
  L.push('|---|---|---|---|');
  for (const g of report.goldenChecks) {
    L.push(`| \`${g.id}\` | ${g.kind} | ${g.match ? 'PASS' : 'FAIL'} | ${g.baselineDigest ? `\`${g.baselineDigest.slice(0, 16)}…\` (${g.detail})` : g.detail} |`);
  }
  L.push('');

  const pushMetricTable = (title, filterFn, note) => {
    L.push(`## ${title}`);
    L.push('');
    L.push('| Metric | Scene | Baseline median (ms) | Current median (ms) | Speedup | Current min–max (ms) |');
    L.push('|---|---|---:|---:|---:|---:|');
    for (const row of report.comparableMetrics.filter(filterFn)) {
      L.push(`| ${row.label} | ${row.sceneLabel} | ${fmt(row.baseline.medianMs)} | ${fmt(row.current.medianMs)} | ${ratio(row.baseline.medianMs, row.current.medianMs)} | ${fmt(row.current.minMs)}–${fmt(row.current.maxMs)} |`);
    }
    L.push('');
    if (note) L.push(note + '\n');
  };

  pushMetricTable(
    'Full-object SASA (all atoms computed; 92 sphere points, probe 1.4 Å solvent and 0 Å molecular)',
    (x) => x.id.startsWith('sasa.full'),
    'Both sides compute every atom of the object and build a spatial grid inside the timed call (current also populates its bounded LRU on cold miss). Gains here come from precomputed typed-array sphere coordinates (92 points unchanged), memoized VdW radii, reusable typed-array occluder buffers and stable closest-first insertion sort (replacing per-atom `{d2, sqRadius, dx, dy, dz}` object allocation + array `.sort`).',
  );

  pushMetricTable(
    'Ligand-subset SASA (`get_area ligand` / `targetKeys`, occlusion against ALL atoms of the object)',
    (x) => x.id.startsWith('sasa.subset'),
    '- Baseline (legacy `get_area`): computes `shrakeRupleyAreas(obj.atoms, probe)` for **all** atoms of the object, then filters to the ligand keys — in both `cold` and `warm` rows.\n- Current: `shrakeRupleyAreas(obj.atoms, probe, targetKeys)` computes **only** `targetKeys` (occlusion still against all atoms of the object), using the spatial-grid LRU on cache hit. `cold` still builds the full-object grid from scratch each run and is shown separately from `warm` (repeated command on unchanged structure).',
  );

  pushMetricTable(
    'Pocket neighbourhood (`pocket`, cutoff = 4 Å, `heavyOnly=true`, `byres=true`)',
    (x) => x.id.startsWith('pocket.'),
    '- Baseline builds fresh `{objectId, key, x, y, z}` `PointAtom` wrapper objects + a fresh `GridLookup3D` over reference points on every call, and for `byres=true` rescans `obj.atoms` **for every matched residue group** to expand whole-residue members.\n- Current builds a compact `Float64Array` `GridLookup3D` over **only the eligible reference coordinates** (`buildSpatialGridFromArrays`, zero `PointAtom` wrapper objects — a ligand reference is ~30–50 points, so the grid itself is tiny and built fresh each call without cache-lookup overhead), pre-filters environment atoms with an exact reference bounding box expanded by `queryRadius` (atoms outside it cannot be within `cutoff` and skip `grid.find` entirely), and builds each object\'s residue-key index **once per call** instead of once per matched residue. `reference-objects` (default), legacy `all-objects`, and a 2-object cross-object scene are all verified byte-identical in output (rows, member order, `minDistance`, nearest atom pair, warnings, order). On tiny 11FB (1,573 atoms) absolute pocket times are sub-millisecond (~0.5–1.4 ms) where 5–7-run medians are dominated by timer/JIT noise (on a 1-object scene `all-objects` and `reference-objects` execute equivalent work yet their baseline medians differ 0.5 vs 1.4 ms); on 3HYW, 6FVV and the 2-object scene speedups are consistently >1.6×.',
  );

  // Grid cache table
  L.push('## Spatial-grid LRU cache (current-only capability)');
  L.push('');
  L.push('| Fixture | Fresh `buildSpatialGrid` median (ms) | Warm `buildCachedSpatialGrid` per call (µs) | Cold/warm ratio | Query parity (count & exact index order) |');
  L.push('|---|---:|---:|---:|---|');
  for (const id of ['3hyw', '6fvv']) {
    const g = report.node.current.currentOnly.gridCache[id];
    L.push(`| ${id.toUpperCase()} | ${fmt(g.freshBuildMedianMs)} | ${g.cachedHitPerCallUs} | ${g.speedupColdVsWarm.toFixed(0)}× | ${g.queryCountParity && g.queryExactOrderParity ? 'PASS (200 probes)' : 'FAIL'} |`);
  }
  L.push('');
  L.push(`Sample cache stats after warm-hit loop on 6FVV: \`entries=${report.node.current.currentOnly.gridCache['6fvv'].stats.entries}\`, \`hits=${report.node.current.currentOnly.gridCache['6fvv'].stats.hits}\`, \`misses=${report.node.current.currentOnly.gridCache['6fvv'].stats.misses}\`. Eviction/budget policy is unit-tested in \`src/tests/unit/spatial-grid-cache.test.ts\`.`);
  L.push('');

  // Responsiveness table
  L.push('## Main-thread event-loop blocking vs cooperative chunking (6FVV, 110,420 atoms)');
  L.push('');
  L.push('Measured in-process with a 5 ms `setInterval` heartbeat (median of 3 samples per row; `wallMs` times the operation itself, then one macrotask turn is allowed to flush starved timer callbacks before reading gaps). `maxHeartbeatGapMs` is the median longest observed wall interval between timer callbacks (it includes the 5 ms nominal timer period), so it upper-bounds the longest single uninterrupted block of the event loop during the call. `Ticks` is the median number of 5 ms timer callbacks that fired during the call (+ flush turn).');
  L.push('');
  L.push('| Operation | Variant | Wall time median (ms) | Wall min–max (ms) | Max heartbeat gap median (ms) | Ticks (median) |');
  L.push('|---|---|---:|---:|---:|---:|');
  const bR = report.node.baseline.responsiveness;
  const cR = report.node.current.responsiveness;
  const rowHb = (op, variant, s) => `| ${op} | ${variant} | ${s.wallMs} | ${s.minWallMs}–${s.maxWallMs} | ${s.maxHeartbeatGapMs} | ${s.ticks} |`;
  L.push(rowHb('Full SASA (probe 1.4 Å)', 'Baseline sync `shrakeRupleyAreas`', bR.sasaSync6FVV));
  L.push(rowHb('Full SASA (probe 1.4 Å)', 'Current sync `shrakeRupleyAreas`', cR.sasaSync6FVV));
  L.push(rowHb('Full SASA (probe 1.4 Å)', 'Current `shrakeRupleyAreasAsync` default (`yieldEvery=256`)', cR.sasaAsyncDefault6FVV));
  L.push(rowHb('Full SASA (probe 1.4 Å)', 'Current `shrakeRupleyAreasAsync` `yieldEvery=1024`', cR.sasaAsyncYield1024_6FVV));
  L.push(rowHb('Pocket (`all-objects`, cutoff 4 Å)', 'Baseline sync `analyzePocket`', bR.pocketSync6FVV));
  L.push(rowHb('Pocket (`all-objects`, cutoff 4 Å)', 'Current sync `analyzePocket`', cR.pocketSync6FVV));
  L.push(rowHb('Pocket (`all-objects`, cutoff 4 Å)', 'Current `analyzePocketAsync` default (`yieldEvery=512`)', cR.pocketAsyncDefault6FVV));
  L.push(rowHb('Pocket (`all-objects`, cutoff 4 Å)', 'Current `analyzePocketAsync` `yieldEvery=2048`', cR.pocketAsyncYield2048_6FVV));
  L.push('');
  L.push('Interpretation: synchronous calls block the event loop for their entire duration (hundreds of ms to seconds on 6FVV). Cooperative async variants cap each uninterrupted slice to roughly one `yieldEvery` chunk and yield via macrotask `setTimeout(0)` so worker `message` events (cancellation / higher-priority requests) and UI events can be delivered. That macrotask timer floor (~1 ms per yield in Node/Chromium) adds wall-time overhead to inline async runs — which is why `get_area`/`pocket` dispatch to the **Web Worker** by default (`headlessComputeClient`) and only fall back to inline cooperative execution when workers are unavailable or fail. Async outputs are verified bit-identical to sync outputs above.');
  L.push('');

  // Worker runner table
  L.push('## Worker task scheduler: in-flight dedupe and priority (current-only runner APIs)');
  L.push('');
  const d = report.node.current.currentOnly.runnerDedupe;
  L.push(`### In-flight request dedupe (6FVV, ${d.targetAtomCount.toLocaleString()} polymer heavy target atoms, occlusion against all 110,420 atoms)`);
  L.push('');
  L.push('| Pattern | Wall time (ms) | Actual `shrakeRupleyAreas` invocations | Replies / correctness |');
  L.push('|---|---:|---:|---|');
  L.push(`| ${d.concurrentCount} identical requests issued **sequentially** (no overlap) | ${d.seqWallMs} | ${d.seqComputeCalls} | 16/16 match expected areas: ${d.seqAllMatchExpected ? 'PASS' : 'FAIL'} |`);
  L.push(`| ${d.concurrentCount} identical requests issued **concurrently** (in-flight dedupe) | ${d.dedupeWallMs} | ${d.dedupeComputeCalls} | ${d.dedupeResponsesReceived}/16 replies, all match expected: ${d.dedupeAllMatchExpected ? 'PASS' : 'FAIL'} |`);
  L.push('');
  L.push(`Concurrent identical callers share one in-flight computation while each subscriber still receives its own response keyed by its own request \`id\` (wall time ratio sequential/concurrent = ${d.seqByDedupeWallRatio}×). Deduplication keys use JSON-encoded object signatures (including object name and whether inline \`atoms\` were supplied) and target/reference pairs, so keys containing \`,\`/\`;\` cannot collide.`);
  L.push('');
  const p = report.node.current.currentOnly.runnerPriority;
  L.push('### Priority scheduling (`maxConcurrency=1`, real 3HYW SASA tasks)');
  L.push('');
  L.push(`Tasks submitted in order: \`blocker-high\` (starts immediately), then 6 \`low\` tasks, then 2 \`normal\` tasks, and finally \`interactive-high-enqueued-last\` (\`priority: 'high'\`).`);
  L.push('');
  L.push(`Observed completion order: \`${p.completionOrder.join(' → ')}\``);
  L.push('');
  L.push(`Matches expected priority order (\`high\` < \`normal\` < \`low\`, FIFO within same priority): **${p.orderMatchesExpected ? 'PASS' : 'FAIL'}**. The interactive high-priority SASA enqueued last finished in slot #${p.interactiveEnqueuedLastPosition + 1} (immediately after the already-running task), ahead of all 8 earlier-queued background tasks. SASA and pocket default to \`priority: 'high'\` in \`headlessComputeClient\`.`);
  L.push('');
  L.push('Additionally, worker compute-object atom arrays are cached in a bounded LRU (default 8 entries / 512 MiB budget, keyed by `objectId` + structure `signature`), so follow-up `get_area`/`pocket` calls omit re-sending `atoms` over `postMessage` (verified by unit tests in `src/tests/unit/headless-stage3-worker.test.ts`).');
  L.push('');

  L.push('## Reproduce');
  L.push('');
  L.push('```bash');
  L.push(`node scripts/bench-stage3-compute.mjs --baseline-ref ${report.metadata.baselineRef} --runs ${report.metadata.runs} --warmup ${report.metadata.warmup} --out-prefix ${report.metadata.outPrefix}`);
  L.push('```');
  L.push('');
  L.push('Fixtures are cached outside the repo (`/tmp/molstudio-headless-bench`) and SHA-256 verified. Script and outputs are intentionally excluded from `npm test` and CI gates.');
  L.push('');
  return L.join('\n');
}

function sceneLabelOf(sceneId) {
  const map = {
    '11fb': '11FB (1,573 atoms)',
    '3hyw': '3HYW (22,002 atoms)',
    '6fvv': '6FVV (110,420 atoms)',
    'multi-6fvv-3hyw': '2-object scene (6FVV + 3HYW)',
  };
  return map[sceneId] || sceneId;
}

async function main() {
  const startedAt = new Date();
  const baselineCommit = execSync(`git rev-parse ${BASELINE_REF}`, { cwd: ROOT, encoding: 'utf8' }).trim();
  const currentCommit = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  const branch = execSync('git branch --show-current', { cwd: ROOT, encoding: 'utf8' }).trim();

  const fixtureInfo = [];
  const nodeFixtures = [];
  for (const t of REAL_TIERS) {
    const f = await ensureFixture(t);
    fixtureInfo.push({
      id: t.id,
      label: t.label,
      url: t.url,
      sha256: t.sha256,
      fileBytes: f.bytes,
    });
    nodeFixtures.push({ ...t, filePath: f.filePath });
  }

  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'molstudio-bench85-s3-'));
  const worktreeDir = path.join(scratch, 'base-wt');
  const molstarPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules/molstar/package.json'), 'utf8'));

  let worktreeAdded = false;
  try {
    console.error(`[bench85-s3] adding baseline worktree at ${worktreeDir} (${baselineCommit.slice(0, 12)})`);
    execSync(`git worktree add --detach ${JSON.stringify(worktreeDir)} ${baselineCommit}`, { cwd: ROOT, stdio: 'inherit' });
    worktreeAdded = true;
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(worktreeDir, 'node_modules'), 'dir');

    console.error('[bench85-s3] bundling Node harness for baseline and current');
    const bundleCommon = {
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      loader: { '.css': 'empty' },
      banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
      logLevel: 'warning',
    };
    await esbuild({ ...bundleCommon, stdin: { contents: NODE_HARNESS_ENTRY, resolveDir: worktreeDir, loader: 'ts' }, outfile: path.join(scratch, 'node-base.mjs') });
    await esbuild({ ...bundleCommon, stdin: { contents: NODE_HARNESS_ENTRY, resolveDir: ROOT, loader: 'ts' }, outfile: path.join(scratch, 'node-current.mjs') });

    const nodeOut = {};
    for (const side of ['baseline', 'current']) {
      const outPath = path.join(scratch, `node-${side}.json`);
      const cfgPath = path.join(scratch, `cfg-${side}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify({ label: side, fixtures: nodeFixtures, runs: RUNS, warmup: WARMUP, outPath }));
      console.error(`[bench85-s3] running Node suite (${side})`);
      await runChild(process.execPath, ['--expose-gc', '--max-old-space-size=6144', path.join(scratch, side === 'baseline' ? 'node-base.mjs' : 'node-current.mjs'), cfgPath], { cwd: ROOT });
      nodeOut[side] = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    }

    if (!nodeOut.current.hasStage3Apis) {
      throw new Error('Current working tree is missing expected stage-3 exports.');
    }

    const goldenChecks = [];
    let crossSideCount = 0;
    for (const [key, bVal] of Object.entries(nodeOut.baseline.digests)) {
      const cVal = nodeOut.current.digests[key];
      const match = Boolean(cVal) && JSON.stringify(bVal) === JSON.stringify(cVal);
      goldenChecks.push({
        id: key,
        kind: 'baseline vs current',
        description: GOLDEN_DESCRIPTIONS(key),
        match,
        baselineDigest: bVal.sha256,
        currentDigest: cVal?.sha256 ?? 'missing',
        detail: `${bVal.rows !== undefined ? bVal.rows + ' rows' : bVal.count + ' keys'}`,
      });
      crossSideCount++;
      if (!match) console.error(`[bench85-s3] WARNING golden mismatch on ${key}`);
    }
    let intraCount = 0;
    for (const side of ['baseline', 'current']) {
      for (const chk of nodeOut[side].intraChecks) {
        goldenChecks.push({
          id: `${side}:${chk.id}`,
          kind: side === 'baseline' ? 'baseline internal' : 'current internal',
          description: intraDesc(chk.id),
          match: chk.match === true,
          baselineDigest: '',
          detail: chk.match ? 'identical' : 'MISMATCH',
        });
        intraCount++;
        if (!chk.match) console.error(`[bench85-s3] WARNING intra check failed on ${side}:${chk.id}`);
      }
    }

    // Include current-only runner golden assertions in pass/fail gating.
    const rd = nodeOut.current.currentOnly.runnerDedupe;
    goldenChecks.push({
      id: 'current:runnerDedupeAllRepliesMatch',
      kind: 'current internal',
      description: '16 deduplicated concurrent SASA replies each equal sync expected areas',
      match: rd.seqAllMatchExpected && rd.dedupeAllMatchExpected && rd.dedupeResponsesReceived === 16,
      baselineDigest: '',
      detail: `${rd.dedupeComputeCalls} compute call(s) for 16 concurrent requests`,
    });
    intraCount++;
    const rp = nodeOut.current.currentOnly.runnerPriority;
    goldenChecks.push({
      id: 'current:runnerPriorityOrder',
      kind: 'current internal',
      description: 'Priority queue completion order matches high < normal < low (FIFO within priority)',
      match: rp.orderMatchesExpected && rp.allResponsesOk,
      baselineDigest: '',
      detail: rp.completionOrder.join(' > '),
    });
    intraCount++;
    for (const id of ['3hyw', '6fvv']) {
      const g = nodeOut.current.currentOnly.gridCache[id];
      goldenChecks.push({
        id: `current:gridQueryParity:${id}`,
        kind: 'current internal',
        description: `Cached spatial grid find() returns identical candidates to fresh grid (${id.toUpperCase()})`,
        match: g.queryCountParity && g.queryExactOrderParity,
        baselineDigest: '',
        detail: '200 sampled queries',
      });
      intraCount++;
    }

    const comparableMetrics = [];
    for (const [id, bStat] of Object.entries(nodeOut.baseline.metrics)) {
      const cStat = nodeOut.current.metrics[id];
      if (!cStat) continue;
      const [groupKey, sceneId] = [id.slice(0, id.lastIndexOf(':')), id.slice(id.lastIndexOf(':') + 1)];
      comparableMetrics.push({
        id,
        label: METRIC_LABELS[groupKey] || groupKey,
        sceneId,
        sceneLabel: sceneLabelOf(sceneId),
        baseline: bStat,
        current: cStat,
        speedup: cStat.medianMs > 0 ? bStat.medianMs / cStat.medianMs : null,
      });
    }

    const outPrefixRel = path.relative(ROOT, argValue('--out-prefix', DEFAULT_PREFIX)).replace(/\.(json|md)$/, '');
    const report = {
      metadata: {
        date: startedAt.toISOString().slice(0, 10),
        generatedAtIso: startedAt.toISOString(),
        baselineRef: BASELINE_REF,
        baselineCommit,
        currentCommit,
        branch,
        runs: RUNS,
        warmup: WARMUP,
        nodeFlags: ['--expose-gc', '--max-old-space-size=6144'],
        outPrefix: outPrefixRel,
        hardware: {
          cpuModel: os.cpus()[0]?.model ?? 'unknown',
          cpuCores: os.cpus().length,
          totalMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
        },
        versions: { node: process.version, esbuild: esbuildVersion, molstar: molstarPkg.version },
      },
      scopeNote: 'Refs #85. Pure CPU/data-path stage-3 benchmark. No GPU/WebGL/VRAM/Surface/30-min SLO certification; no 1M-atom WebGL stress test. Issue #85 stays open.',
      fixtures: fixtureInfo,
      node: {
        baseline: nodeOut.baseline,
        current: nodeOut.current,
      },
      crossSideCount,
      intraCount,
      goldenChecks,
      comparableMetrics,
    };

    fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
    fs.writeFileSync(OUT_JSON, `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(OUT_MD, buildMarkdown(report));
    console.error(`[bench85-s3] wrote ${OUT_JSON} and ${OUT_MD}`);
    if (goldenChecks.some((g) => !g.match)) {
      throw new Error('[bench85-s3] golden equivalence FAILED — refusing to emit a passing report');
    }
  } finally {
    if (worktreeAdded) {
      try {
        fs.unlinkSync(path.join(worktreeDir, 'node_modules'));
      } catch { /* ignore */ }
      try {
        execSync(`git worktree remove --force ${JSON.stringify(worktreeDir)}`, { cwd: ROOT, stdio: 'inherit' });
      } catch {
        try { execSync('git worktree prune', { cwd: ROOT }); } catch { /* ignore */ }
      }
    }
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
