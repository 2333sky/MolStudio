#!/usr/bin/env node
/**
 * Repeatable main-thread benchmark for Mol* headless structure loading & NCI.
 *
 * Measures in real Chromium served by `vite preview` (production `vite build`
 * assets, no Vite dev server / HMR overhead):
 *   1. CIF.parseText / parsePDB
 *   2. trajectoryFromMmCIF / trajectoryFromPDB
 *   3. Structure.ofModel
 *   4. attachStructureSecondaryStructure (Mol* SecondaryStructureProvider 'auto')
 *   5. extractStructureData
 *   6. finalizeAtoms + posByKey / atomsByUnit index maps (as in loadHeadlessStructure)
 *   7. computeStructureValenceHints (ValenceModel)
 *   8. computeHeadlessInteractions (fixed cutoff + fixed single-ligand-instance selection)
 * Plus:
 *   - exact `loadHeadlessStructure()` wall time on the browser main thread;
 *   - continuous `loadHeadlessStructure` + `computeHeadlessInteractions` runs with
 *     `PerformanceObserver('longtask')` and rAF frame-gap sampling to quantify
 *     main-thread blocking / dropped frames.
 *
 * Tiers are real RCSB PDB/mmCIF entries (no synthetic coordinate replication).
 * Files are cached OUTSIDE the repo in `/tmp/molstudio-headless-bench` (override
 * with `BENCH_CACHE_DIR`) and verified by SHA-256 before every run.
 *
 * Deliberately NOT wired into `npm test` or CI: browser timing is hardware-dependent.
 *
 * Example invocation (exclusive lock is mandatory):
 *   node /tmp/ms-tools/heavy-lock.mjs exec --mode exclusive -- \
 *     env E2E_CHROMIUM_PATH="$E2E_CHROMIUM_PATH" E2E_PORT=5427 \
 *     node scripts/bench-headless-structure.mjs \
 *       --json docs/benchmarks/headless-structure-2026-12-29.json \
 *       --markdown docs/benchmarks/headless-structure-2026-12-29.md
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { chromium } from '@playwright/test';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const argv = process.argv.slice(2);
function argValue(flag, fallback) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
}
const RUNS = Number(argValue('--runs', '6'));
const WARMUP = Number(argValue('--warmup', '1'));
const CUTOFF = Number(argValue('--cutoff', '5'));
const E2E_PORT = Number(process.env.E2E_PORT || 5427);
const PREVIEW_PORT = Number(argValue('--port', String(E2E_PORT + 10000)));
const SKIP_BUILD = argv.includes('--no-build');
const CACHE_DIR = process.env.BENCH_CACHE_DIR || '/tmp/molstudio-headless-bench';
const OUT_JSON = argValue(
  '--json',
  path.join(ROOT, 'docs/benchmarks/headless-structure-2026-12-29.json'),
);
const OUT_MD = argValue(
  '--markdown',
  path.join(ROOT, 'docs/benchmarks/headless-structure-2026-12-29.md'),
);

export const TIERS = [
  {
    id: 'small-pdb-11fb',
    label: 'Small — 11FB (PDB)',
    format: 'pdb',
    pdbId: '11FB',
    url: 'https://files.rcsb.org/download/11FB.pdb',
    sha256: 'd2ab746cdf99298cdd596e5367ea754f19d72508d4d7160759794fd164ba8475',
    ligandResn: 'GDP',
  },
  {
    id: 'medium-cif-3hyw',
    label: 'Medium — 3HYW (mmCIF)',
    format: 'mmcif',
    pdbId: '3HYW',
    url: 'https://files.rcsb.org/download/3HYW.cif',
    sha256: '71edcf35f4cce362c2523a47031b7ae00b272e7dd0dbd46a6219141c4fcf9f1a',
    ligandResn: 'FAD',
  },
  {
    id: 'large-cif-6fvv',
    label: 'Large — 6FVV (mmCIF)',
    format: 'mmcif',
    pdbId: '6FVV',
    url: 'https://files.rcsb.org/download/6FVV.cif',
    sha256: '9636a48ee1d933963cf77049ab8dd086ac44956b1a0896e04ce54bbac98cc88a',
    ligandResn: 'ATP',
  },
];

const sha256Hex = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

async function ensureFixture(tier) {
  await fsp.mkdir(CACHE_DIR, { recursive: true });
  const filePath = path.join(CACHE_DIR, path.basename(new URL(tier.url).pathname));
  if (fs.existsSync(filePath)) {
    const existing = await fsp.readFile(filePath);
    if (sha256Hex(existing) === tier.sha256) {
      return { filePath, text: existing.toString('utf8'), bytes: existing.length };
    }
    console.error(`[bench] cached ${filePath} SHA-256 mismatch; re-downloading`);
  }
  // Also seed from /tmp/molstudio-d4-bench if present (offline re-use, still hash-verified).
  const preseed = path.join('/tmp/molstudio-d4-bench', path.basename(filePath));
  if (fs.existsSync(preseed)) {
    const pre = await fsp.readFile(preseed);
    if (sha256Hex(pre) === tier.sha256) {
      await fsp.writeFile(filePath, pre);
      return { filePath, text: pre.toString('utf8'), bytes: pre.length };
    }
  }
  console.error(`[bench] downloading ${tier.url}`);
  const res = await fetch(tier.url);
  if (!res.ok) throw new Error(`Download failed for ${tier.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const digest = sha256Hex(buf);
  if (digest !== tier.sha256) {
    throw new Error(`SHA-256 mismatch for ${tier.url}: got ${digest}, expected ${tier.sha256}`);
  }
  await fsp.writeFile(filePath, buf);
  return { filePath, text: buf.toString('utf8'), bytes: buf.length };
}

function runCommand(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: 'inherit', ...options });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with code=${code} signal=${signal}`));
    });
  });
}

const BENCH_ENTRY = `
import { CIF } from 'molstar/lib/mol-io/reader/cif.js';
import { parsePDB } from 'molstar/lib/mol-io/reader/pdb/parser.js';
import { trajectoryFromMmCIF } from 'molstar/lib/mol-model-formats/structure/mmcif.js';
import { trajectoryFromPDB } from 'molstar/lib/mol-model-formats/structure/pdb.js';
import { Structure } from 'molstar/lib/mol-model/structure.js';
import { SyncRuntimeContext } from 'molstar/lib/mol-task/execution/synchronous.js';
import { SecondaryStructureProvider } from 'molstar/lib/mol-model-props/computed/secondary-structure.js';
import { DefaultDSSPComputationProps } from 'molstar/lib/mol-model-props/computed/secondary-structure/dssp.js';
import { AssetManager } from 'molstar/lib/mol-util/assets.js';
import { finalizeAtoms } from './src/domain/atoms.ts';
import {
  attachStructureSecondaryStructure,
  extractStructureData,
  computeStructureValenceHints,
  computeHeadlessInteractions,
  loadHeadlessStructure,
} from './src/engine/molstarCore.ts';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
function summarize(values) {
  const s = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);
  return {
    medianMs: Number(percentile(s, 50).toFixed(2)),
    p90Ms: Number(percentile(s, 90).toFixed(2)),
    minMs: Number((s[0] ?? 0).toFixed(2)),
    maxMs: Number((s[s.length - 1] ?? 0).toFixed(2)),
    meanMs: Number(mean.toFixed(2)),
  };
}
const round = (n) => Number(n.toFixed(2));

function selectLigand(table, ligandResn) {
  // Deterministic fixed selection: first (by chain, resSeq, insCode) non-water instance
  // of ligandResn when present; otherwise the largest non-polymer, non-solvent organic
  // residue instance (ties broken lexicographically). Never includes solvent.
  const groups = new Map();
  for (const a of table.atoms) {
    if (a.isPolymer || a.isSolvent || a.resn === 'HOH') continue;
    if (ligandResn && a.resn !== ligandResn) continue;
    const rk = a.residueKey;
    let g = groups.get(rk);
    if (!g) { g = { residueKey: rk, chain: a.chain, resSeq: a.resSeq, insCode: a.insCode, resn: a.resn, keys: [] }; groups.set(rk, g); }
    g.keys.push(a.key);
  }
  const all = [...groups.values()].sort((a, b) =>
    a.chain.localeCompare(b.chain) || a.resSeq - b.resSeq || a.insCode.localeCompare(b.insCode)
  );
  let chosen = all[0];
  if (!chosen) {
    const fallbackGroups = new Map();
    for (const a of table.atoms) {
      if (a.isPolymer || a.isSolvent || !a.isOrganic) continue;
      const arr = fallbackGroups.get(a.residueKey) || [];
      arr.push(a.key);
      fallbackGroups.set(a.residueKey, arr);
    }
    const list = [...fallbackGroups.values()].map((keys) => ({ keys })).sort((a, b) => b.keys.length - a.keys.length || a.keys[0].localeCompare(b.keys[0]));
    chosen = list[0] ? { resn: ligandResn || '(fallback)', residueKey: '', keys: list[0].keys } : { resn: '', residueKey: '', keys: table.atoms.slice(0, 20).map((a) => a.key) };
  }
  return chosen;
}

function buildRecordMaps(unitRanges, table) {
  const posByKey = new Map();
  for (const atom of table.atoms) posByKey.set(atom.key, { x: atom.x, y: atom.y, z: atom.z });
  const atomsByUnit = new Map();
  for (const range of unitRanges) {
    atomsByUnit.set(range.unit, table.atoms.slice(range.start, range.start + range.length).map((atom) => atom.key));
  }
  return { posByKey, atomsByUnit };
}

async function runStagesOnce(tier, sourceText, cutoff) {
  const times = {};
  let t0 = performance.now();
  let parsed;
  if (tier.format === 'mmcif') parsed = await CIF.parseText(sourceText).run();
  else parsed = await parsePDB(sourceText, tier.objectId).run();
  times.parseMs = performance.now() - t0;
  if (parsed.isError) throw new Error('Parse failed: ' + parsed.message);

  t0 = performance.now();
  const trajectory = tier.format === 'mmcif'
    ? await trajectoryFromMmCIF(parsed.result.blocks[0], parsed.result).run()
    : await trajectoryFromPDB(parsed.result).run();
  times.trajectoryMs = performance.now() - t0;

  t0 = performance.now();
  const structure = Structure.ofModel(trajectory.representative);
  times.structureOfModelMs = performance.now() - t0;

  t0 = performance.now();
  await attachStructureSecondaryStructure(structure, SyncRuntimeContext);
  times.dsspMs = performance.now() - t0;

  // Pure Kabsch-Sander DSSP on a fresh Structure instance (no deposited HELIX/SHEET reuse),
  // representing AlphaFold/TMol/unannotated model outputs.
  const dsspOnlyStructure = Structure.ofModel(trajectory.representative);
  t0 = performance.now();
  await SecondaryStructureProvider.attach(
    { runtime: SyncRuntimeContext, assetManager: new AssetManager() },
    dsspOnlyStructure,
    { type: { name: 'dssp', params: { ...DefaultDSSPComputationProps } } },
  );
  times.dsspKabschSanderMs = performance.now() - t0;
  times.dsspKabschSanderPlusValenceMs = 0; // filled after valence stage below

  t0 = performance.now();
  const { rawAtoms, bonds, unitRanges } = extractStructureData(structure);
  times.extractStructureDataMs = performance.now() - t0;

  t0 = performance.now();
  const table = finalizeAtoms(tier.objectId, rawAtoms, bonds);
  const maps = buildRecordMaps(unitRanges, table);
  times.finalizeAndIndexMs = performance.now() - t0;

  t0 = performance.now();
  const valenceHints = await computeStructureValenceHints(structure, unitRanges, table, SyncRuntimeContext);
  times.valenceMs = performance.now() - t0;

  const loaded = {
    objectId: tier.objectId,
    structure,
    rawAtoms,
    bonds,
    unitRanges,
    table,
    atomsByUnit: maps.atomsByUnit,
    posByKey: maps.posByKey,
    valenceHints,
  };
  const ligandChoice = selectLigand(table, tier.ligandResn);
  const ligandMap = new Map([[tier.objectId, new Set(ligandChoice.keys)]]);

  t0 = performance.now();
  const nci = await computeHeadlessInteractions(new Map([[tier.objectId, loaded]]), ligandMap, cutoff);
  times.nciMs = performance.now() - t0;

  times.dsspKabschSanderPlusValenceMs = times.dsspKabschSanderMs + times.valenceMs;
  times.dsspPlusValenceMs = times.dsspMs + times.valenceMs;
  times.stageLoadSumMs = times.parseMs + times.trajectoryMs + times.structureOfModelMs + times.dsspMs + times.extractStructureDataMs + times.finalizeAndIndexMs + times.valenceMs;
  times.stageLoadPlusNciMs = times.stageLoadSumMs + times.nciMs;

  const ssCounts = { H: 0, S: 0, other: 0 };
  for (const a of table.atoms) {
    if (a.ss === 'H') ssCounts.H++;
    else if (a.ss === 'S') ssCounts.S++;
    else ssCounts.other++;
  }

  return {
    times,
    counts: {
      atoms: table.atoms.length,
      residues: table.residueCount,
      units: structure.units.length,
      chains: table.chains.length,
      unitRanges: unitRanges.length,
      bonds: bonds.length,
      valenceHints: valenceHints.size,
      ssHelixAtoms: ssCounts.H,
      ssSheetAtoms: ssCounts.S,
      ssEmptyAtoms: ssCounts.other,
      modelCount: trajectory.frames?.length ?? 1,
      unitIds: structure.units.length,
    },
    ligand: { resn: ligandChoice.resn, residueKey: ligandChoice.residueKey, atomCount: ligandChoice.keys.length },
    nciContactCount: nci.length,
  };
}

function makeBlockingMonitor() {
  const longtasks = [];
  const rafTimes = [];
  let observing = false;
  let rafId = 0;
  let observer = null;
  if (typeof PerformanceObserver !== 'undefined' && PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
    observer = new PerformanceObserver((list) => {
      if (!observing) return;
      for (const e of list.getEntries()) longtasks.push({ startTime: e.startTime, duration: e.duration });
    });
    observer.observe({ type: 'longtask', buffered: false });
  }
  return {
    start() {
      observing = true;
      const loop = () => { if (observing) { rafTimes.push(performance.now()); rafId = requestAnimationFrame(loop); } };
      rafId = requestAnimationFrame(loop);
      // Ensure at least one pre-block frame is recorded before the synchronous load starts.
      return new Promise((resolve) => requestAnimationFrame(() => resolve()));
    },
    async finish() {
      // Capture one final frame boundary after work ends, then stop.
      await new Promise((resolve) => requestAnimationFrame(() => { rafTimes.push(performance.now()); resolve(); }));
      observing = false;
      cancelAnimationFrame(rafId);
      if (observer) {
        try {
          for (const e of observer.takeRecords()) longtasks.push({ startTime: e.startTime, duration: e.duration });
          observer.disconnect();
        } catch { /* ignore */ }
      }
      const gaps = [];
      for (let i = 1; i < rafTimes.length; i++) gaps.push(rafTimes[i] - rafTimes[i - 1]);
      const ltDurations = longtasks.map((l) => l.duration);
      const maxGap = gaps.length ? Math.max(...gaps) : 0;
      return {
        longtaskSupported: !!observer,
        longtaskCount: ltDurations.length,
        longtaskTotalMs: round(ltDurations.reduce((a, b) => a + b, 0)),
        longtaskMaxMs: round(ltDurations.length ? Math.max(...ltDurations) : 0),
        longtaskOver100Ms: ltDurations.filter((d) => d > 100).length,
        longtaskOver200Ms: ltDurations.filter((d) => d > 200).length,
        rafSampleCount: rafTimes.length,
        rafMaxGapMs: round(maxGap),
        rafGapsOver50Ms: gaps.filter((g) => g > 50).length,
        rafGapsOver100Ms: gaps.filter((g) => g > 100).length,
        estimatedDroppedFrames: gaps.reduce((acc, g) => acc + Math.max(0, Math.floor(g / 16.667) - 1), 0),
      };
    },
  };
}

async function runContinuous(tier, sourceText, cutoff, mode) {
  if (window.gc) { try { window.gc(); } catch { /* ignore */ } }
  await new Promise((r) => setTimeout(r, 100));
  const monitor = makeBlockingMonitor();
  await monitor.start();
  const t0 = performance.now();
  let loadMs = 0;
  let nciMs = 0;
  const loaded = await loadHeadlessStructure(tier.objectId, tier.format, sourceText);
  const t1 = performance.now();
  loadMs = t1 - t0;
  if (mode === 'load-plus-nci') {
    const ligandChoice = selectLigand(loaded.table, tier.ligandResn);
    const ligandMap = new Map([[tier.objectId, new Set(ligandChoice.keys)]]);
    await computeHeadlessInteractions(new Map([[tier.objectId, loaded]]), ligandMap, cutoff);
  }
  const wallMs = performance.now() - t0;
  const block = await monitor.finish();
  return { wallMs, loadMs, nciMs: mode === 'load-plus-nci' ? wallMs - loadMs : 0, block };
}

window.__runTierBenchmark = async ({ tier, sourceText, cutoff, warmup, runs }) => {
  const warm = [];
  for (let i = 0; i < warmup; i++) {
    warm.push(await runStagesOnce(tier, sourceText, cutoff));
    await runContinuous(tier, sourceText, cutoff, 'load');
    await runContinuous(tier, sourceText, cutoff, 'load-plus-nci');
  }
  if (window.gc) { try { window.gc(); } catch { /* ignore */ } }
  await new Promise((r) => setTimeout(r, 200));

  const stageRuns = [];
  const loadOnlyRuns = [];
  const loadPlusNciRuns = [];
  let lastMeta = null;
  for (let i = 0; i < runs; i++) {
    if (window.gc) { try { window.gc(); } catch { /* ignore */ } }
    await new Promise((r) => setTimeout(r, 100));
    const stage = await runStagesOnce(tier, sourceText, cutoff);
    stageRuns.push(stage.times);
    lastMeta = { counts: stage.counts, ligand: stage.ligand, nciContactCount: stage.nciContactCount };

    const loadOnly = await runContinuous(tier, sourceText, cutoff, 'load');
    loadOnlyRuns.push(loadOnly);

    const full = await runContinuous(tier, sourceText, cutoff, 'load-plus-nci');
    loadPlusNciRuns.push(full);
  }

  const metricKeys = Object.keys(stageRuns[0] || {});
  const stages = {};
  for (const key of metricKeys) stages[key] = summarize(stageRuns.map((r) => r[key]));

  const summarizeBlocks = (runsList, wallSelector) => {
    const walls = runsList.map(wallSelector);
    const sum = (field) => runsList.reduce((acc, r) => acc + r.block[field], 0);
    const maxOf = (field) => runsList.reduce((m, r) => Math.max(m, r.block[field]), 0);
    return {
      wall: summarize(walls),
      longtaskRunsWithAny: runsList.filter((r) => r.block.longtaskCount > 0).length,
      longtaskTotalCount: sum('longtaskCount'),
      longtaskMeanTotalMs: round(sum('longtaskTotalMs') / runsList.length),
      longtaskMaxSingleMs: round(maxOf('longtaskMaxMs')),
      longtaskTotalOver200Ms: sum('longtaskOver200Ms'),
      rafMaxGapMs: round(maxOf('rafMaxGapMs')),
      rafGapsOver50MsPerRunMean: round(sum('rafGapsOver50Ms') / runsList.length),
      rafGapsOver100MsPerRunMean: round(sum('rafGapsOver100Ms') / runsList.length),
      estimatedDroppedFramesPerRunMean: round(sum('estimatedDroppedFrames') / runsList.length),
      runs: runsList.map((r) => ({ wallMs: round(wallSelector(r)), ...r.block })),
    };
  };

  return {
    warmupRuns: warmup,
    measuredRuns: runs,
    cutoffAngstrom: cutoff,
    runtime: {
      runtimeContext: 'SyncRuntimeContext (Mol* synchronous RuntimeContext)',
      ua: navigator.userAgent,
      hardwareConcurrency: navigator.hardwareConcurrency,
      deviceMemoryGb: navigator.deviceMemory ?? null,
    },
    ...lastMeta,
    stages,
    loadHeadlessStructure: summarize(loadOnlyRuns.map((r) => r.loadMs)),
    blocking: {
      loadOnly: summarizeBlocks(loadOnlyRuns, (r) => r.loadMs),
      loadPlusNci: summarizeBlocks(loadPlusNciRuns, (r) => r.wallMs),
    },
  };
};
`;

function fmt(n) {
  return Number(n).toFixed(1);
}

function buildMarkdown(report) {
  const lines = [];
  lines.push('# Headless structure & NCI main-thread benchmark (D4a)');
  lines.push('');
  lines.push(`Date: ${report.metadata.dateLocal}  `);
  lines.push(`Branch commit: \`${report.metadata.gitCommit}\`  `);
  lines.push(`Build: **production** \`vite build\` + \`vite preview\` (port ${report.metadata.previewPort}), harness bundled with esbuild \`minify: true\`; **Vite dev server / HMR overhead excluded**.`);
  lines.push('');
  lines.push('## Environment');
  lines.push('');
  lines.push(`- CPU: ${report.metadata.hardware.cpuModel} (${report.metadata.hardware.cpuCores} logical cores)`);
  lines.push(`- RAM: ${report.metadata.hardware.totalMemoryGb} GB; OS: ${report.metadata.hardware.platform} ${report.metadata.hardware.release}`);
  lines.push(`- Node: ${report.metadata.versions.node}; Chromium: ${report.metadata.versions.chromium} (Playwright Chromium executable)`);
  lines.push(`- User agent: \`${report.metadata.browserUserAgent}\``);
  lines.push(`- Mol* runtime context: \`${report.tiers[0].runtime.runtimeContext}\` — all heavy stages execute synchronously on the browser main thread.`);
  lines.push(`- Protocol: warm-up ${report.tiers[0].warmupRuns} pass(es) + **${report.tiers[0].measuredRuns} measured iterations** per stage per tier; medians and p90 reported (plus min–max for key stages). Main-thread blocking measured during back-to-back continuous \`loadHeadlessStructure\` and \`loadHeadlessStructure\` + \`computeHeadlessInteractions\` runs with \`PerformanceObserver('longtask')\` and rAF timestamps.`);
  lines.push(`- Fixed NCI parameters: cutoff = **${report.tiers[0].cutoffAngstrom} Å**; ligand selection = first instance (by chain, resSeq, insertion code) of fixed ligand comp id per tier, weak hydrogen bonds disabled via existing \`buildInteractionProviders\` defaults.`);
  lines.push('');
  lines.push('## Fixture sizes & provenance (real RCSB structures, no synthetic scaling)');
  lines.push('');
  lines.push('| Tier | Source & format | SHA-256 (verified) | File size | Atoms | Residues | Units | Chains | ss H / S / unassigned | Fixed ligand (atoms) | NCI contacts |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---|---|---:|');
  for (const t of report.tiers) {
    const c = t.counts;
    lines.push(
      `| ${t.label} | [\`${t.url.split('/').pop()}\`](${t.url}) (${t.format}) | \`${t.sha256.slice(0, 16)}…\` | ${(t.fileBytes / 1024 / 1024).toFixed(2)} MB | ${c.atoms.toLocaleString()} | ${c.residues.toLocaleString()} | ${c.units} | ${c.chains} | ${c.ssHelixAtoms} / ${c.ssSheetAtoms} / ${c.ssEmptyAtoms} | ${t.ligand.resn} (${t.ligand.atomCount}) | ${t.nciContactCount} |`,
    );
  }
  lines.push('');
  lines.push('Full SHA-256 values:');
  for (const t of report.tiers) lines.push(`- ${t.id}: \`${t.sha256}\``);
  lines.push('');
  lines.push('> Note on secondary structure: `attachStructureSecondaryStructure` uses Mol* `SecondaryStructureProvider` in `auto` mode. For experimental PDB-archive entries with deposited secondary structure (`_struct_conf` / HELIX / SHEET — present in all three crystal fixtures here), `auto` reuses `ModelSecondaryStructure` (~0.2–0.7 ms). For unannotated / non-archive models (e.g. AlphaFold, TMol predictions), `auto` runs Kabsch–Sander DSSP. We therefore report both the exact `auto` stage and a separate **forced Kabsch–Sander DSSP** stage (`dsspKabschSanderMs`) on a fresh `Structure.ofModel` of the same coordinates.');
  lines.push('');
  lines.push('## Stage timings on browser main thread (ms, median [p90] over measured runs)');
  lines.push('');
  const stageLabels = [
    ['parseMs', 'Parse (CIF.parseText / parsePDB)'],
    ['trajectoryMs', 'Trajectory build'],
    ['structureOfModelMs', 'Structure.ofModel'],
    ['dsspMs', 'attachStructureSecondaryStructure (auto, as in loadHeadlessStructure)'],
    ['dsspKabschSanderMs', 'Pure Kabsch–Sander DSSP (forced dssp, unannotated-model cost)'],
    ['extractStructureDataMs', 'extractStructureData'],
    ['finalizeAndIndexMs', 'finalizeAtoms + maps'],
    ['valenceMs', 'computeStructureValenceHints'],
    ['dsspPlusValenceMs', 'DSSP (auto) + valence combined'],
    ['dsspKabschSanderPlusValenceMs', 'Pure DSSP + valence combined'],
    ['stageLoadSumMs', 'Headless load stage sum'],
    ['nciMs', 'computeHeadlessInteractions (NCI)'],
    ['stageLoadPlusNciMs', 'Stage load sum + NCI'],
  ];
  for (const t of report.tiers) {
    lines.push(`### ${t.label} (${t.counts.atoms.toLocaleString()} atoms, ${t.counts.residues.toLocaleString()} residues)`);
    lines.push('');
    lines.push('| Stage | Median (ms) | p90 (ms) | Min–Max (ms) |');
    lines.push('|---|---:|---:|---:|');
    for (const [key, label] of stageLabels) {
      const s = t.stages[key];
      lines.push(`| ${label} | ${fmt(s.medianMs)} | ${fmt(s.p90Ms)} | ${fmt(s.minMs)}–${fmt(s.maxMs)} |`);
    }
    lines.push(`| \`loadHeadlessStructure()\` API wall time (end-to-end) | ${fmt(t.loadHeadlessStructure.medianMs)} | ${fmt(t.loadHeadlessStructure.p90Ms)} | ${fmt(t.loadHeadlessStructure.minMs)}–${fmt(t.loadHeadlessStructure.maxMs)} |`);
    lines.push('');
  }
  lines.push('## Main-thread blocking during continuous runs (large tier & all tiers)');
  lines.push('');
  lines.push('| Tier | Scenario | Wall median (ms) | Runs with longtask | Mean longtasks/run | Mean longtask ms/run | Max longtask (ms) | Longtasks >200 ms (total) | Max rAF gap (ms) | rAF gaps >50 ms (mean/run) | Est. dropped frames (mean/run) |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const t of report.tiers) {
    for (const [key, label] of [['loadOnly', 'loadHeadlessStructure only'], ['loadPlusNci', 'loadHeadlessStructure + NCI']]) {
      const b = t.blocking[key];
      lines.push(`| ${t.label} | ${label} | ${fmt(b.wall.medianMs)} | ${b.longtaskRunsWithAny}/${t.measuredRuns} | ${(b.longtaskTotalCount / t.measuredRuns).toFixed(1)} | ${fmt(b.longtaskMeanTotalMs)} | ${fmt(b.longtaskMaxSingleMs)} | ${b.longtaskTotalOver200Ms} | ${fmt(b.rafMaxGapMs)} | ${fmt(b.rafGapsOver50MsPerRunMean)} | ${fmt(b.estimatedDroppedFramesPerRunMean)} |`);
    }
  }
  lines.push('');
  lines.push('## Reproduce');
  lines.push('');
  lines.push('```bash');
  lines.push('node /tmp/ms-tools/heavy-lock.mjs exec --mode exclusive -- \\');
  lines.push('  env E2E_CHROMIUM_PATH="$E2E_CHROMIUM_PATH" E2E_PORT=5427 \\');
  lines.push(`  node scripts/bench-headless-structure.mjs --runs ${report.metadata.runs} --cutoff ${report.tiers[0].cutoffAngstrom}`);
  lines.push('```');
  lines.push('');
  lines.push('Fixtures are downloaded on demand from `files.rcsb.org` into `/tmp/molstudio-headless-bench` and verified by the SHA-256 hashes above before execution. Script is intentionally excluded from `npm test` and CI gates.');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const startedAt = new Date();
  console.error(`[bench] 1/4 fetching & SHA-256 verifying fixtures in ${CACHE_DIR}`);
  const fixtureTexts = new Map();
  const tierMeta = new Map();
  for (const tier of TIERS) {
    const f = await ensureFixture(tier);
    fixtureTexts.set(tier.id, f.text);
    tierMeta.set(tier.id, { fileBytes: f.bytes, sha256: tier.sha256, url: tier.url });
  }

  if (!SKIP_BUILD) {
    console.error('[bench] 2/4 running production vite build');
    await runCommand(process.execPath, [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'build']);
  }

  console.error('[bench] bundling browser benchmark harness with esbuild');
  const harnessOut = path.join(ROOT, 'dist/__d4_bench.js');
  await esbuild({
    stdin: { contents: BENCH_ENTRY, resolveDir: ROOT, loader: 'ts' },
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    outfile: harnessOut,
    logLevel: 'warning',
  });
  fs.writeFileSync(
    path.join(ROOT, 'dist/__d4_bench.html'),
    '<!doctype html><html><head><meta charset="utf-8"><title>D4 benchmark</title></head><body><script type="module" src="/__d4_bench.js"></script></body></html>',
  );

  console.error(`[bench] 3/4 starting vite preview on port ${PREVIEW_PORT}`);
  const preview = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', String(PREVIEW_PORT), '--strictPort'],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  preview.stdout.on('data', (d) => process.stderr.write(`[preview] ${d}`));
  preview.stderr.on('data', (d) => process.stderr.write(`[preview-err] ${d}`));

  let browser = null;
  try {
    const baseUrl = `http://127.0.0.1:${PREVIEW_PORT}`;
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        const r = await fetch(`${baseUrl}/__d4_bench.html`);
        if (r.ok) break;
      } catch { /* not ready */ }
      if (Date.now() > deadline) throw new Error('Timed out waiting for vite preview server');
      await new Promise((r) => setTimeout(r, 250));
    }

    if (!process.env.E2E_CHROMIUM_PATH) throw new Error('E2E_CHROMIUM_PATH is required');
    browser = await chromium.launch({
      executablePath: process.env.E2E_CHROMIUM_PATH,
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--js-flags=--expose-gc',
      ],
    });
    const chromiumVersion = browser.version();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on('pageerror', (err) => console.error('[pageerror]', err));
    await page.goto(`${baseUrl}/__d4_bench.html`, { waitUntil: 'load' });
    await page.bringToFront();
    await page.waitForFunction(() => typeof window.__runTierBenchmark === 'function');
    const userAgent = await page.evaluate(() => navigator.userAgent);

    console.error('[bench] 4/4 running browser main-thread tiers');
    const tierResults = [];
    for (const tier of TIERS) {
      console.error(`[bench] tier ${tier.id} ...`);
      const meta = tierMeta.get(tier.id);
      const result = await page.evaluate(
        async (args) => window.__runTierBenchmark(args),
        {
          tier: { id: tier.id, objectId: tier.pdbId, format: tier.format, ligandResn: tier.ligandResn },
          sourceText: fixtureTexts.get(tier.id),
          cutoff: CUTOFF,
          warmup: WARMUP,
          runs: RUNS,
        },
      );
      tierResults.push({ id: tier.id, label: tier.label, format: tier.format, url: tier.url, sha256: tier.sha256, fileBytes: meta.fileBytes, ...result });
      console.error(`[bench] ${tier.id} done: load median ${result.loadHeadlessStructure.medianMs} ms, NCI median ${result.stages.nciMs.medianMs} ms`);
      await page.reload({ waitUntil: 'load' });
      await page.bringToFront();
      await page.waitForFunction(() => typeof window.__runTierBenchmark === 'function');
    }

    let gitCommit = 'unknown';
    try {
      const { execSync } = await import('node:child_process');
      gitCommit = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
    } catch { /* ignore */ }

    const report = {
      metadata: {
        date: startedAt.toISOString().slice(0, 10),
        dateLocal: `${startedAt.getFullYear()}-${String(startedAt.getMonth() + 1).padStart(2, '0')}-${String(startedAt.getDate()).padStart(2, '0')}`,
        generatedAtIso: startedAt.toISOString(),
        gitCommit,
        buildMode: 'production vite build + vite preview (no HMR/dev server)',
        previewPort: PREVIEW_PORT,
        runs: RUNS,
        warmup: WARMUP,
        hardware: {
          cpuModel: os.cpus()[0]?.model ?? 'unknown',
          cpuCores: os.cpus().length,
          totalMemoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
        },
        versions: {
          node: process.version,
          chromium: chromiumVersion,
          esbuild: (await import('esbuild')).version,
        },
        browserUserAgent: userAgent,
      },
      tiers: tierResults,
    };

    fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
    fs.writeFileSync(OUT_JSON, `${JSON.stringify(report, null, 2)}\n`);
    fs.writeFileSync(OUT_MD, buildMarkdown(report));
    console.error(`[bench] wrote ${OUT_JSON} and ${OUT_MD}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    preview.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 3000);
      preview.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    for (const p of [harnessOut, path.join(ROOT, 'dist/__d4_bench.html')]) {
      try { fs.rmSync(p, { force: true }); } catch { /* ignore */ }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
