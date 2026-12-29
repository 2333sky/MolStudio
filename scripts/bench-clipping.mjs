#!/usr/bin/env node
/**
 * Reproducible before/after benchmark for two-plane Side View clip updates (#71).
 *
 * Usage:
 *   E2E_CHROMIUM_PATH="/path/to/chrome" node scripts/bench-clipping.mjs
 *
 * Measures real Mol* state batch commits, normal vs dedicated surface-coloring
 * node commits, geometry rebuilds and frame/commit durations in Chromium for:
 *   1. legacy immediate (un-coalesced) per-input `syncClippingPlanes()` burst (120 inputs)
 *   2. legacy `studioApi.setClipping` per input (120 inputs, full domain + viewer sync)
 *   3. rAF-batched burst: 120 `previewClipping()` inputs in one frame + final commit
 *   4. rAF-paced drag: 120 `previewClipping()` inputs across 120 animation frames + final commit
 *
 * Starts its own Vite dev server on BENCH_PORT (default 5361) and cleans up on exit.
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.BENCH_PORT ?? 5361);
const BASE = `http://127.0.0.1:${PORT}`;
const N = Number(process.env.BENCH_INPUTS ?? 120);

function resolveChromium() {
  if (process.env.E2E_CHROMIUM_PATH) return process.env.E2E_CHROMIUM_PATH;
  try {
    const p = chromium.executablePath();
    return p;
  } catch {
    return undefined;
  }
}

async function main() {
  const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Vite startup timed out')), 90_000);
    server.stdout.on('data', (d) => {
      if (String(d).includes(String(PORT))) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Vite exited early (${code})`));
    });
  });

  const executablePath = resolveChromium();
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(BASE);
    await page.waitForFunction(
      async () => {
        const mod = await import('/src/stores/studioStore.ts');
        return mod.useStudio.getState().viewerReady;
      },
      { timeout: 60_000 },
    );

    const result = await page.evaluate(async (inputCount) => {
      const mod = await import('/src/stores/studioStore.ts');
      const session = mod.session;
      const api = mod.studioApi;

      // Load fixture 1hsg via file-like upload through session loadFile.
      const pdbResp = await fetch('/tests/e2e/fixtures/1hsg.pdb');
      if (!pdbResp.ok) throw new Error(`fixture fetch failed: ${pdbResp.status}`);
      const pdbText = await pdbResp.text();
      await session.openPdbText(pdbText, '1hsg');
      const obj = session.domain.objects[session.domain.objects.length - 1];

      await api.executeCommand('show cartoon');
      await api.executeCommand('show surface');
      // Dedicated surface-coloring rep (Kyte-Doolittle, non-grid) alongside normal reps.
      await api.setHydrophobicitySurface({ scaleId: 'kyte-doolittle-1982', target: 'all' });
      api.setLiveCameraState({ position: [0, 0, 70], target: [0, 0, 0], up: [0, 1, 0] });
      await api.setClipping({ enabled: true, mode: 'slab', near: 8, far: 20 });
      // Let initial viewer sync settle.
      await new Promise((r) => setTimeout(r, 1200));

      const viewer = session.viewer;
      const plugin = viewer.plugin;
      let repCellCount = 0;
      for (const [ref] of plugin.state.data.cells.entries()) {
        if (typeof ref === 'string' && ref.endsWith('/rep')) repCellCount++;
      }

      const inputs = Array.from({ length: inputCount }, (_, i) => ({
        enabled: true,
        mode: 'slab',
        near: Math.round((5 + i * 0.12) * 100) / 100,
        far: Math.round((20 - i * 0.06) * 100) / 100,
      }));

      const settle = async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise((r) => requestAnimationFrame(() => r(null)));
        }
        await new Promise((r) => setTimeout(r, 250));
        if (viewer.lastClipBatchPromise) {
          try {
            await viewer.lastClipBatchPromise;
          } catch {
            /* ignore */
          }
        }
      };

      const runCase = async (name, fn) => {
        // Reset to a known baseline clip outside the measured window.
        await api.setClipping({ enabled: true, mode: 'slab', near: 8, far: 20 });
        await settle();
        viewer.resetClippingPerfCounters();
        const eventsBefore = mod.useStudio.getState().scriptLines.length;
        const t0 = performance.now();
        const extra = await fn();
        const wallMs = performance.now() - t0;
        await settle();
        const wallWithSettleMs = performance.now() - t0;
        const perf = viewer.getClippingPerfCounters();
        const eventsAfter = mod.useStudio.getState().scriptLines.length;
        return {
          name,
          wallMs: Math.round(wallMs * 100) / 100,
          wallWithSettleMs: Math.round(wallWithSettleMs * 100) / 100,
          clipBatchCommits: perf.clipBatchCommits,
          normalRepCommits: perf.normalRepCommits,
          dedicatedSurfaceCommits: perf.dedicatedSurfaceCommits,
          normalRepNodeUpdates: perf.normalRepNodeUpdates,
          dedicatedSurfaceNodeUpdates: perf.dedicatedSurfaceNodeUpdates,
          geometryRebuilds: perf.geometryRebuilds,
          commitDurationMs: {
            mean: Math.round(perf.summary.mean * 1000) / 1000,
            p95: Math.round(perf.summary.p95 * 1000) / 1000,
            max: Math.round(perf.summary.max * 1000) / 1000,
          },
          frameIntervalMs: {
            mean: Math.round(perf.intervalSummary.mean * 100) / 100,
            p95: Math.round(perf.intervalSummary.p95 * 100) / 100,
          },
          scriptLinesAdded: eventsAfter - eventsBefore,
          ...extra,
        };
      };

      const results = [];

      results.push(
        await runCase('legacy-unbatched-sync-per-input', async () => {
          for (const s of inputs) {
            viewer.clipping = s;
            viewer.syncClippingPlanes();
            if (viewer.lastClipBatchPromise) await viewer.lastClipBatchPromise;
          }
          return {};
        }),
      );

      results.push(
        await runCase('legacy-setClipping-per-input', async () => {
          for (const s of inputs) {
            await api.setClipping(s);
          }
          return {};
        }),
      );

      results.push(
        await runCase('raf-batch-same-frame-burst', async () => {
          for (const s of inputs) void api.previewClipping(s);
          await api.setClipping(inputs[inputs.length - 1]);
          return {};
        }),
      );

      results.push(
        await runCase('raf-batch-coalesced-4-per-frame', async () => {
          // Simulate a 240 Hz pointer stream on a 60 Hz display: 4 inputs/frame over 30 frames.
          let idx = 0;
          for (let frame = 0; frame < inputCount / 4; frame++) {
            for (let k = 0; k < 4 && idx < inputCount; k++, idx++) {
              void api.previewClipping(inputs[idx]);
            }
            await new Promise((r) => requestAnimationFrame(() => r(null)));
          }
          await api.setClipping(inputs[inputs.length - 1]);
          return {};
        }),
      );

      results.push(
        await runCase('raf-batch-paced-per-frame', async () => {
          for (const s of inputs) {
            await api.previewClipping(s);
            await new Promise((r) => requestAnimationFrame(() => r(null)));
          }
          await api.setClipping(inputs[inputs.length - 1]);
          return {};
        }),
      );

      return {
        scene: { atomCount: obj.atoms.length, repCellCount },
        results,
      };
    }, N);

    const output = {
      generatedAt: new Date().toISOString(),
      hardware: {
        cpu: os.cpus()[0]?.model ?? 'unknown',
        cores: os.cpus().length,
        memoryGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
        platform: `${os.platform()} ${os.arch()} (${os.release()})`,
      },
      browserVersion: browser.version(),
      inputCount: N,
      ...result,
    };

    const outDir = path.join(ROOT, 'docs/benchmarks');
    mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, 'side-view-clipping-bench.json');
    writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
    console.log(JSON.stringify(output, null, 2));
    console.log(`Saved ${outPath}`);
  } finally {
    await browser.close();
    server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
