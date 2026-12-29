#!/usr/bin/env node
/**
 * Reproducible MLP Web Worker benchmark (Issue #66: 1万 = 10,000 and 10万 = 100,000 atoms).
 *
 * Measures real Vite-bundled module Web Workers (`src/engine/mlpField.worker.ts`)
 * inside headless Chromium (Playwright):
 *   - worker wall time (submit -> done on main thread, excluding pre-pack) and
 *     worker-reported pure kernel `computeMs`;
 *   - main-thread packing / budget pre-check time (`planMlpField`);
 *   - main-thread long tasks (`PerformanceObserver` `longtask` count, total and
 *     max duration) during worker computation vs a one-shot synchronous
 *     `computeMlpField` baseline on the main thread;
 *   - peak JS heap: worker self-reported max `performance.memory.usedJSHeapSize`
 *     sampled at chunk boundaries and main-thread max sampled every 25 ms
 *     (Chrome quantizes `usedJSHeapSize`; exact output grid bytes also reported);
 *   - numerical parity: worker vs sync reference max absolute pointwise error.
 *
 * Not wired into `npm test` or CI. Serves via a temporary Vite dev server and
 * always terminates it and Chromium on exit.
 *
 * Example:
 *   E2E_CHROMIUM_PATH="..." node scripts/bench-mlp-worker.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build as esbuild } from 'esbuild';
import { Worker as NodeWorker } from 'node:worker_threads';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const argv = process.argv.slice(2);
const argValue = (flag, fallback) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PORT = Number(argValue('--port', process.env.BENCH_PORT || '5347'));
const OUT_JSON = path.resolve(
  ROOT,
  argValue('--json', 'docs/benchmarks/mlp-worker-results.json'),
);
const OUT_MD = path.resolve(
  ROOT,
  argValue('--markdown', 'docs/graphics/mlp-worker-benchmark.md'),
);
const SKIP_SYNC = argv.includes('--skip-sync-baseline');

function sysctl(name, fallback = '') {
  try {
    return execFileSync('sysctl', ['-n', name], { encoding: 'utf8' }).trim();
  } catch {
    return fallback;
  }
}

async function waitForHttp(url, timeoutMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok || res.status < 500) return;
    } catch {
      // server not up yet
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for Vite server at ${url}`);
}

const BROWSER_TIER_FN = async ({ atomCount, boxSide, runs, warmup, skipSync }) => {
  const summarize = (values) => {
    const s = [...values].sort((a, b) => a - b);
    const pick = (q) => s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))] ?? 0;
    const mean = values.reduce((a, b) => a + b, 0) / (values.length || 1);
    const r = (n) => Number(n.toFixed(2));
    return { median: r(pick(0.5)), min: r(s[0] ?? 0), max: r(s[s.length - 1] ?? 0), mean: r(mean) };
  };
  const clientMod = await import(/* @vite-ignore */ '/src/engine/mlpFieldClient.ts');
  const jobMod = await import(/* @vite-ignore */ '/src/domain/mlpFieldJob.ts');
  const refMod = await import(/* @vite-ignore */ '/src/domain/mlpField.ts');

  // Deterministic synthetic protein-like heavy atoms inside a cube of `boxSide` Å.
  const palette = [
    ['PHE', 'CB', 'C'], ['PHE', 'CD1', 'C'], ['LEU', 'CG', 'C'], ['ILE', 'CD1', 'C'],
    ['VAL', 'CG1', 'C'], ['ALA', 'CA', 'C'], ['ALA', 'CB', 'C'], ['LYS', 'NZ', 'N'],
    ['ARG', 'CZ', 'C'], ['ASP', 'OD1', 'O'], ['SER', 'OG', 'O'], ['TRP', 'NE1', 'N'],
    ['MSE', 'SE', 'SE'], ['TYR', 'OH', 'O'], ['PHE', 'N', 'N'], ['LEU', 'O', 'O'],
  ];
  let seed = (atomCount ^ 0x9e3779b9) >>> 0;
  const rand = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const atoms = new Array(atomCount);
  for (let i = 0; i < atomCount; i++) {
    const [resn, name, elem] = palette[i % palette.length];
    atoms[i] = {
      resn,
      name,
      elem,
      x: rand() * boxSide,
      y: rand() * boxSide,
      z: rand() * boxSide,
    };
  }

  const runWorkerOnce = async () => {
    const tPack0 = performance.now();
    const plan = jobMod.planMlpField(atoms, {});
    const packMs = performance.now() - tPack0;

    const longTasks = [];
    let obs = null;
    try {
      obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) longTasks.push(e.duration);
      });
      obs.observe({ entryTypes: ['longtask'] });
    } catch {
      obs = null;
    }
    const heapSamples = [];
    const sampleHeap = () => {
      const m = performance.memory?.usedJSHeapSize;
      if (typeof m === 'number') heapSamples.push(m);
    };
    sampleHeap();
    const timer = setInterval(sampleHeap, 25);

    let workerMetrics = {};
    const t0 = performance.now();
    const runner = clientMod.createMlpComputeRunner();
    const run = runner(
      { jobId: `bench-${atomCount}-${Math.random()}`, plan },
      {
        onProgress: () => {},
        onMetrics: (m) => {
          workerMetrics = m;
        },
      },
    );
    const field = await run.promise;
    const wallMs = performance.now() - t0;
    clearInterval(timer);
    if (obs) {
      for (const e of obs.takeRecords()) longTasks.push(e.duration);
      obs.disconnect();
    }
    sampleHeap();
    const longTaskTotalMs = longTasks.reduce((a, b) => a + b, 0);
    const longTaskMaxMs = longTasks.length ? Math.max(...longTasks) : 0;
    const mainPeakHeap = heapSamples.length ? Math.max(...heapSamples) : undefined;

    return {
      field,
      metrics: {
        packMs,
        wallMs,
        endToEndMs: packMs + wallMs,
        workerComputeMs: workerMetrics.workerComputeMs,
        workerPeakHeapBytes: workerMetrics.workerPeakHeapBytes,
        mainPeakHeapBytes: mainPeakHeap,
        longTaskCount: longTasks.length,
        longTaskTotalMs,
        longTaskMaxMs,
      },
    };
  };

  for (let i = 0; i < warmup; i++) await runWorkerOnce();

  const runsOut = [];
  let lastField = null;
  for (let i = 0; i < runs; i++) {
    const r = await runWorkerOnce();
    lastField = r.field;
    runsOut.push(r.metrics);
    // Let GC breathe and avoid timer-clamp artefacts between reps.
    await new Promise((res) => setTimeout(res, 40));
  }

  // Geometry + memory summary from a non-detached plan.
  const infoPlan = jobMod.planMlpField(atoms, {});

  // Synchronous reference baseline on main thread (also used to verify accuracy).
  let syncBaseline = null;
  let maxAbsError = null;
  if (!skipSync) {
    const longTasks = [];
    let obs = null;
    try {
      obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) longTasks.push(e.duration);
      });
      obs.observe({ entryTypes: ['longtask'] });
    } catch {
      obs = null;
    }
    const t0 = performance.now();
    const refField = refMod.computeMlpField(atoms, {});
    const syncMs = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 100));
    if (obs) {
      for (const e of obs.takeRecords()) longTasks.push(e.duration);
      obs.disconnect();
    }
    let maxErr = 0;
    for (let i = 0; i < refField.values.length; i++) {
      const d = Math.abs(refField.values[i] - lastField.values[i]);
      if (d > maxErr) maxErr = d;
    }
    maxAbsError = maxErr;
    syncBaseline = {
      wallMs: Number(syncMs.toFixed(2)),
      longTaskCount: longTasks.length,
      longTaskTotalMs: Number(longTasks.reduce((a, b) => a + b, 0).toFixed(2)),
      longTaskMaxMs: Number((longTasks.length ? Math.max(...longTasks) : 0).toFixed(2)),
    };
  }

  return {
    requestedAtoms: atomCount,
    boxSideAngstrom: boxSide,
    activeAtomCount: infoPlan.atomCount,
    spacing: infoPlan.spacing,
    maxDistance: infoPlan.maxDistance,
    dimensions: infoPlan.dimensions,
    totalVoxels: infoPlan.totalVoxels,
    gridBytes: infoPlan.estimatedBytes,
    gridMiB: Number((infoPlan.estimatedBytes / (1024 * 1024)).toFixed(2)),
    runs,
    warmup,
    metrics: {
      packMs: summarize(runsOut.map((m) => m.packMs)),
      wallMs: summarize(runsOut.map((m) => m.wallMs)),
      endToEndMs: summarize(runsOut.map((m) => m.endToEndMs)),
      workerComputeMs: summarize(runsOut.map((m) => m.workerComputeMs ?? 0)),
      maxObservedLongTaskCount: Math.max(...runsOut.map((m) => m.longTaskCount)),
      sumLongTaskCount: runsOut.reduce((s, m) => s + m.longTaskCount, 0),
      maxLongTaskTotalMs: Math.max(...runsOut.map((m) => m.longTaskTotalMs)),
      maxLongTaskSingleMs: Math.max(...runsOut.map((m) => m.longTaskMaxMs)),
      workerPeakHeapBytesMax: Math.max(...runsOut.map((m) => m.workerPeakHeapBytes ?? 0)),
      mainPeakHeapBytesMax: Math.max(...runsOut.map((m) => m.mainPeakHeapBytes ?? 0)),
    },
    maxAbsErrorVsSync: maxAbsError,
    syncBaseline,
  };
};

const main = async () => {
  const hardware = {
    model: sysctl('hw.model', 'unknown'),
    cpu: sysctl('machdep.cpu.brand_string', os.cpus()[0]?.model ?? 'unknown'),
    physicalCores: Number(sysctl('hw.physicalcpu', String(os.cpus().length))),
    logicalCores: os.cpus().length,
    totalMemoryBytes: Number(sysctl('hw.memsize', String(os.totalmem()))),
    platform: `${process.platform} ${os.release()} ${os.arch()}`,
  };
  const env = { ...process.env };
  const vite = spawn(
    process.execPath,
    [path.join(ROOT, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let viteLog = '';
  vite.stdout.on('data', (d) => { viteLog += String(d); });
  vite.stderr.on('data', (d) => { viteLog += String(d); });

  const baseURL = `http://127.0.0.1:${PORT}`;
  let browser = null;
  try {
    await waitForHttp(baseURL);
    browser = await chromium.launch({
      executablePath: process.env.E2E_CHROMIUM_PATH || undefined,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.error('[pageerror]', e.message));
    await page.goto(baseURL, { waitUntil: 'domcontentloaded' });
    // Ensure dev modules compile before running timed tiers.
    await page.evaluate(async () => {
      await import(/* @vite-ignore */ '/src/engine/mlpFieldClient.ts');
    });

    const tiers = [
      { atomCount: 10_000, boxSide: 65, runs: 9, warmup: 2 },
      { atomCount: 100_000, boxSide: 140, runs: 7, warmup: 1 },
    ];
    const results = [];
    for (const tier of tiers) {
      console.error(`[bench-mlp-worker] running ${tier.atomCount} atoms...`);
      const r = await page.evaluate(BROWSER_TIER_FN, { ...tier, skipSync: SKIP_SYNC });
      console.error(
        `[bench-mlp-worker] ${tier.atomCount}: worker wall median ${r.metrics.wallMs.median} ms, ` +
          `longTasks=${r.metrics.sumLongTaskCount}, maxAbsErr=${r.maxAbsErrorVsSync}`,
      );
      results.push(r);
    }

    // Exact worker-thread peak RSS cross-check via Node worker_threads running
    // the exact same pure chunked kernel (`runMlpFieldChunks`). Node's
    // `process.resourceUsage().maxRSS` is reported in kilobytes on all OSes.
    const nodeWorkerResults = await runNodeWorkerThreadsTiers();
    for (const r of results) {
      r.nodeWorkerThreads = nodeWorkerResults.find((n) => n.requestedAtoms === r.requestedAtoms) ?? null;
      // Chromium dedicated workers do not expose `performance.memory` (Window-only
      // non-standard API); omit misleading 0.0 values.
      delete r.metrics.workerPeakHeapBytesMax;
    }

    const report = {
      generatedAt: new Date().toISOString(),
      hardware,
      runtime: {
        node: process.version,
        chromium: browser.version(),
      },
      protocol: 'start (transferred Float64 coords/weights) -> Z-slab chunks (<=50 progress posts) -> transferable Float32Array done',
      results,
    };

    fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
    fs.writeFileSync(OUT_JSON, JSON.stringify(report, null, 2) + '\n');
    fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
    fs.writeFileSync(OUT_MD, renderMarkdown(report) + '\n');
    console.error(`[bench-mlp-worker] wrote ${OUT_JSON} and ${OUT_MD}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    vite.kill('SIGTERM');
    await new Promise((resolve) => {
      if (vite.exitCode !== null) return resolve();
      const t = setTimeout(() => {
        try { vite.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 5000);
      vite.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    if (!vite.exitCode && viteLog) {
      // printed only on abnormal failure paths via thrown errors above
    }
  }
};

function mib(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function renderMarkdown(report) {
  const { hardware, runtime, results } = report;
  const lines = [];
  lines.push('# MLP Web Worker Benchmark (Issue #66)');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt} (reproduce with \`E2E_CHROMIUM_PATH="..." node scripts/bench-mlp-worker.mjs\`).`);
  lines.push('');
  lines.push('## Hardware & Runtime');
  lines.push('');
  lines.push(`- Machine: ${hardware.model} (${hardware.cpu}), ${hardware.physicalCores} physical / ${hardware.logicalCores} logical cores`);
  lines.push(`- RAM: ${(hardware.totalMemoryBytes / (1024 ** 3)).toFixed(1)} GiB`);
  lines.push(`- OS: ${hardware.platform}`);
  lines.push(`- Chromium: ${runtime.chromium} (Playwright headless, real module Web Worker), Node driver ${runtime.node}`);
  lines.push(`- Protocol: compact \`Float64Array\` xyz + \`f_i\` buffers transferred zero-copy to a fresh Worker per job; Z-slab chunks (≤ ${50} progress posts) with \`MessageChannel\` macrotask yield between chunks; final \`Float32Array\` transferred back.`);
  lines.push('- Memory pre-check (`planMlpField`): computes exact grid bounds/dimensions and checks byte budget BEFORE allocating the `Float32Array`; never silently coarsens spacing.');
  lines.push('');
  lines.push('## Grid configuration');
  lines.push('');
  lines.push('| Atoms | Box side (Å) | Active f_i≠0 atoms | Spacing (Å) | Grid dims | Voxels | Grid buffer (MiB) |');
  lines.push('|---|---:|---:|---:|---|---:|---:|');
  for (const r of results) {
    lines.push(
      `| ${r.requestedAtoms.toLocaleString()} | ${r.boxSideAngstrom}³ | ${r.activeAtomCount.toLocaleString()} | ${r.spacing} | ${r.dimensions.join('×')} | ${r.totalVoxels.toLocaleString()} | ${r.gridMiB} |`,
    );
  }
  lines.push('');
  lines.push('## Worker runtime, main-thread long tasks & memory');
  lines.push('');
  lines.push('All times in ms. `packMs` = main-thread plan + budget check + typed-array packing (done before posting); `wallMs` = worker submit→done roundtrip (includes worker compute + message/transfer overhead); `endToEndMs` = pack + wall.');
  lines.push('');
  lines.push('| Atoms | Runs (warmup) | packMs median | wallMs median [min–max] | Worker kernel computeMs median | Worker long tasks (total across runs) | Max single long task (ms) |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const r of results) {
    const m = r.metrics;
    lines.push(
      `| ${r.requestedAtoms.toLocaleString()} | ${r.runs} (${r.warmup}) | ${m.packMs.median} | ${m.wallMs.median} [${m.wallMs.min}–${m.wallMs.max}] | ${m.workerComputeMs.median} | ${m.sumLongTaskCount} | ${m.maxLongTaskSingleMs} |`,
    );
  }
  lines.push('');
  lines.push('| Atoms | Main-thread peak JS heap (MiB, max sampled) | Node worker_threads worker peak RSS `maxRSS` (MiB) | Node worker_threads wall time (ms) | Max abs pointwise error vs sync `computeMlpField` |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const r of results) {
    const m = r.metrics;
    lines.push(
      `| ${r.requestedAtoms.toLocaleString()} | ${mib(m.mainPeakHeapBytesMax)} | ${r.nodeWorkerThreads ? mib(r.nodeWorkerThreads.workerMaxRssBytes) : 'n/a'} | ${r.nodeWorkerThreads ? r.nodeWorkerThreads.wallMs.toFixed(2) : 'n/a'} | ${r.maxAbsErrorVsSync === null ? 'skipped' : r.maxAbsErrorVsSync} |`,
    );
  }
  if (results.some((r) => r.syncBaseline)) {
    lines.push('');
    lines.push('### Synchronous main-thread baseline (`computeMlpField`, 1 run per tier)');
    lines.push('');
    lines.push('| Atoms | Sync wall time (ms) | Main-thread long tasks during sync | Sync long-task total (ms) |');
    lines.push('|---|---:|---:|---:|');
    for (const r of results) {
      if (!r.syncBaseline) continue;
      lines.push(
        `| ${r.requestedAtoms.toLocaleString()} | ${r.syncBaseline.wallMs} | ${r.syncBaseline.longTaskCount} | ${r.syncBaseline.longTaskTotalMs} |`,
      );
    }
  }
  lines.push('');
  lines.push('## Methodology notes & limitations');
  lines.push('');
  lines.push('- Input coordinates and `f_i` weights use `Float64Array` (not `Float32Array`) so worker accumulations are bit-identical to the JS number (`float64`) arithmetic in `computeMlpField` (max abs error 0, satisfying the ≤1e-5 requirement). Output is a transferable `Float32Array` matching reference precision.');
  lines.push('- Progress chunks are contiguous Z-plane slabs (`nz` split into ≤50 chunks). Each voxel receives atom contributions in the exact original atom order, preserving IEEE-754 summation order per voxel. Between chunks the worker yields via `MessageChannel` so `cancel` messages are processed, and session cancellation also calls `Worker.terminate()` for immediate CPU stop.');
  lines.push('- Peak memory metrics: Chrome exposes `performance.memory.usedJSHeapSize` only on `Window` (not dedicated workers) and quantizes its values, so main-thread peak JS heap is sampled every 25 ms on the page (includes page isolate + renderer overhead) while exact per-worker peak resident memory (`maxRSS`, `process.resourceUsage()`) is measured by running the identical pure `runMlpFieldChunks` kernel in Node `worker_threads` over the same deterministic 10k/100k inputs (wall time includes worker thread spawn + message + compute). Exact `Float32Array` grid byte sizes are also listed above.');
  lines.push('- Timings measure grid field computation only (not Mol* molecular surface tessellation, which runs separately after commit). Vite dev server served the already-loaded modules; module transform/network happens before the timed window.');
  return lines.join('\n');
}

async function runNodeWorkerThreadsTiers() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlp-worker-bench-'));
  const entryPath = path.join(tmpDir, 'entry.mjs');
  const bundlePath = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(
    entryPath,
    `import { parentPort, workerData } from 'node:worker_threads';
import { planMlpField, runMlpFieldChunks } from ${JSON.stringify(path.join(ROOT, 'src/domain/mlpFieldJob.ts'))};
const { atomCount, boxSide } = workerData;
let seed = (atomCount ^ 0x9e3779b9) >>> 0;
const rand = () => {
  seed = (seed + 0x6d2b79f5) >>> 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const palette = [
  ['PHE', 'CB', 'C'], ['PHE', 'CD1', 'C'], ['LEU', 'CG', 'C'], ['ILE', 'CD1', 'C'],
  ['VAL', 'CG1', 'C'], ['ALA', 'CA', 'C'], ['ALA', 'CB', 'C'], ['LYS', 'NZ', 'N'],
  ['ARG', 'CZ', 'C'], ['ASP', 'OD1', 'O'], ['SER', 'OG', 'O'], ['TRP', 'NE1', 'N'],
  ['MSE', 'SE', 'SE'], ['TYR', 'OH', 'O'], ['PHE', 'N', 'N'], ['LEU', 'O', 'O'],
];
const atoms = new Array(atomCount);
for (let i = 0; i < atomCount; i++) {
  const [resn, name, elem] = palette[i % palette.length];
  atoms[i] = { resn, name, elem, x: rand() * boxSide, y: rand() * boxSide, z: rand() * boxSide };
}
const plan = planMlpField(atoms, {});
const r = await runMlpFieldChunks({
  jobId: 'node-bench', coords: plan.coords, weights: plan.weights,
  origin: plan.origin, dims: plan.dimensions, spacing: plan.spacing, maxDistance: plan.maxDistance,
});
parentPort.postMessage({
  computeMs: r.computeMs,
  maxRssBytes: process.resourceUsage().maxRSS * 1024,
  dims: r.field.dimensions,
}, [r.field.values.buffer]);
`,
  );
  await esbuild({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    outfile: bundlePath,
    logLevel: 'silent',
  });
  const specs = [
    { atomCount: 10_000, boxSide: 65 },
    { atomCount: 100_000, boxSide: 140 },
  ];
  const out = [];
  try {
    for (const s of specs) {
      const t0 = performance.now();
      const res = await new Promise((resolve, reject) => {
        const w = new NodeWorker(bundlePath, { workerData: s });
        w.once('message', (m) => {
          w.terminate().then(() => resolve(m));
        });
        w.once('error', reject);
      });
      const wallMs = performance.now() - t0;
      out.push({
        requestedAtoms: s.atomCount,
        workerMaxRssBytes: res.maxRssBytes,
        workerComputeMs: res.computeMs,
        wallMs,
        dimensions: res.dims,
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return out;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
