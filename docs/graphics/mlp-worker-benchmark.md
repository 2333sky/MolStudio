# MLP Web Worker Benchmark (Issue #66)

Generated: 2026-12-29T12:15:12.439Z (reproduce with `E2E_CHROMIUM_PATH="..." node scripts/bench-mlp-worker.mjs`).

## Hardware & Runtime

- Machine: Mac16,10 (Apple M4), 10 physical / 10 logical cores
- RAM: 16.0 GiB
- OS: darwin 27.3.0 arm64
- Chromium: 151.0.7922.34 (Playwright headless, real module Web Worker), Node driver v26.0.0
- Protocol: compact `Float64Array` xyz + `f_i` buffers transferred zero-copy to a fresh Worker per job; Z-slab chunks (≤ 50 progress posts) with `MessageChannel` macrotask yield between chunks; final `Float32Array` transferred back.
- Memory pre-check (`planMlpField`): computes exact grid bounds/dimensions and checks byte budget BEFORE allocating the `Float32Array`; never silently coarsens spacing.

## Grid configuration

| Atoms | Box side (Å) | Active f_i≠0 atoms | Spacing (Å) | Grid dims | Voxels | Grid buffer (MiB) |
|---|---:|---:|---:|---|---:|---:|
| 10,000 | 65³ | 10,000 | 1 | 86×86×86 | 636,056 | 2.43 |
| 100,000 | 140³ | 100,000 | 1 | 161×161×161 | 4,173,281 | 15.92 |

## Worker runtime, main-thread long tasks & memory

All times in ms. `packMs` = main-thread plan + budget check + typed-array packing (done before posting); `wallMs` = worker submit→done roundtrip (includes worker compute + message/transfer overhead); `endToEndMs` = pack + wall.

| Atoms | Runs (warmup) | packMs median | wallMs median [min–max] | Worker kernel computeMs median | Worker long tasks (total across runs) | Max single long task (ms) |
|---|---|---:|---:|---:|---:|---:|
| 10,000 | 9 (2) | 1.6 | 61.6 [60.1–62.9] | 56.9 | 0 | 0 |
| 100,000 | 7 (1) | 12.5 | 546.5 [478.2–580.6] | 541.4 | 0 | 0 |

| Atoms | Main-thread peak JS heap (MiB, max sampled) | Node worker_threads worker peak RSS `maxRSS` (MiB) | Node worker_threads wall time (ms) | Max abs pointwise error vs sync `computeMlpField` |
|---|---:|---:|---:|---:|
| 10,000 | 102.0 | 135.2 | 93.73 | 0 |
| 100,000 | 196.3 | 147.3 | 580.60 | 0 |

### Synchronous main-thread baseline (`computeMlpField`, 1 run per tier)

| Atoms | Sync wall time (ms) | Main-thread long tasks during sync | Sync long-task total (ms) |
|---|---:|---:|---:|
| 10,000 | 43.2 | 0 | 0 |
| 100,000 | 678.1 | 1 | 691 |

## Methodology notes & limitations

- Input coordinates and `f_i` weights use `Float64Array` (not `Float32Array`) so worker accumulations are bit-identical to the JS number (`float64`) arithmetic in `computeMlpField` (max abs error 0, satisfying the ≤1e-5 requirement). Output is a transferable `Float32Array` matching reference precision.
- Progress chunks are contiguous Z-plane slabs (`nz` split into ≤50 chunks). Each voxel receives atom contributions in the exact original atom order, preserving IEEE-754 summation order per voxel. Between chunks the worker yields via `MessageChannel` so `cancel` messages are processed, and session cancellation also calls `Worker.terminate()` for immediate CPU stop.
- Peak memory metrics: Chrome exposes `performance.memory.usedJSHeapSize` only on `Window` (not dedicated workers) and quantizes its values, so main-thread peak JS heap is sampled every 25 ms on the page (includes page isolate + renderer overhead) while exact per-worker peak resident memory (`maxRSS`, `process.resourceUsage()`) is measured by running the identical pure `runMlpFieldChunks` kernel in Node `worker_threads` over the same deterministic 10k/100k inputs (wall time includes worker thread spawn + message + compute). Exact `Float32Array` grid byte sizes are also listed above.
- Timings measure grid field computation only (not Mol* molecular surface tessellation, which runs separately after commit). Vite dev server served the already-loaded modules; module transform/network happens before the timed window.
