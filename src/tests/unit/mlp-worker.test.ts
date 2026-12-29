import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeMlpField,
  getMlpGrid,
  mlpGridStorageKey,
  type MlpAtomInput,
  type MlpField,
} from '@/domain/mlpField';
import {
  createMlpWorkerController,
  mlpCancelledError,
  planMlpField,
  runMlpFieldChunks,
  MLP_MAX_PROGRESS_CHUNKS,
  type MlpWorkerRequest,
  type MlpWorkerResponse,
} from '@/domain/mlpFieldJob';
import {
  createMlpComputeRunner,
  type MlpComputeRunner,
  type MlpWorkerLike,
} from '@/engine/mlpFieldClient';
import { StudioSession } from '@/stores/session';
import {
  resetMlpComputeStatusForTests,
  useMlpComputeStatusStore,
} from '@/stores/mlpComputeStatus';
import { clearMlpGrids } from '@/domain/mlpField';

const idbMock = vi.hoisted(() => ({ mlp: new Map<string, unknown>() }));
vi.mock('@/persistence/surfaceGrids', () => ({
  saveMlpGridToCache: vi.fn(async (key: string, field: MlpField) => {
    idbMock.mlp.set(key, field);
    return true;
  }),
  loadMlpGridFromCache: vi.fn(async () => null),
  deleteMlpGridFromCache: vi.fn(async () => true),
  deleteEsGridFromCache: vi.fn(async () => true),
  saveEsGridToCache: vi.fn(async () => true),
  loadEsGridFromCache: vi.fn(async () => null),
}));

/** Deterministic PRNG so fixtures never flake across machines. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function loadCrambinMlpAtoms(): MlpAtomInput[] {
  const pdbPath = path.resolve(process.cwd(), 'services/electrostatics/fixtures/1crn.pdb');
  const lines = fs.readFileSync(pdbPath, 'utf8').split(/\r?\n/);
  const atoms: MlpAtomInput[] = [];
  for (const line of lines) {
    if (!line.startsWith('ATOM') && !line.startsWith('HETATM')) continue;
    atoms.push({
      name: line.slice(12, 16).trim(),
      resn: line.slice(17, 20).trim(),
      elem: line.slice(76, 78).trim() || undefined,
      x: Number(line.slice(30, 38)),
      y: Number(line.slice(38, 46)),
      z: Number(line.slice(46, 54)),
    });
  }
  return atoms;
}

function makeMixedFixtureAtoms(): MlpAtomInput[] {
  const resTypes = ['PHE', 'TRP', 'TYR', 'ASP', 'LYS', 'ARG', 'ILE', 'ALA', 'MSE', 'SER', 'GLY', 'UNK'];
  const sideNames: Record<string, string[]> = {
    PHE: ['CA', 'CB', 'CG', 'CD1', 'CZ'],
    TRP: ['CA', 'CB', 'CD1', 'CH2', 'NE1'],
    TYR: ['CA', 'CB', 'OH', 'CZ'],
    ASP: ['N', 'CA', 'C', 'O', 'OD1', 'OD2'],
    LYS: ['N', 'CA', 'NZ', 'CE'],
    ARG: ['CA', 'CZ', 'NH1', 'NH2', 'NE'],
    ILE: ['CA', 'CB', 'CG1', 'CD1'],
    ALA: ['N', 'CA', 'CB', 'O'],
    MSE: ['CA', 'CB', 'SE', 'CE'],
    SER: ['CA', 'OG', 'CB'],
    GLY: ['N', 'CA', 'C', 'O'],
    UNK: ['CA', 'CB'],
  };
  const rand = mulberry32(20261230);
  const atoms: MlpAtomInput[] = [];
  // 24 residues ~ 110 heavy atoms + hydrogens that are ignored for field but bound grid.
  for (let r = 0; r < 24; r++) {
    const resn = resTypes[r % resTypes.length]!;
    const cx = (rand() - 0.5) * 24;
    const cy = (rand() - 0.5) * 20;
    const cz = (rand() - 0.5) * 18;
    for (const name of sideNames[resn]!) {
      atoms.push({
        resn,
        name,
        elem: name[0]!,
        x: cx + (rand() - 0.5) * 2.2,
        y: cy + (rand() - 0.5) * 2.2,
        z: cz + (rand() - 0.5) * 2.2,
      });
    }
    // Add a hydrogen (f_i = 0, expands bounds) to exercise mixed active/bounds semantics.
    atoms.push({ resn, name: 'HA', elem: 'H', x: cx + 1.9, y: cy - 1.3, z: cz + 1.7 });
  }
  return atoms;
}

function maxAbsDiff(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  let max = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i]! - b[i]!);
    if (d > max) max = d;
  }
  return max;
}

function makeSessionPdb(): string {
  const rows: string[] = [];
  const res = [
    { seq: 1, resn: 'ILE', x: 0 },
    { seq: 2, resn: 'PHE', x: 4.1 },
    { seq: 3, resn: 'LEU', x: 16.3 },
    { seq: 4, resn: 'MSE', x: 20.7 },
  ];
  let serial = 1;
  for (const r of res) {
    for (const [name, dx, dy, dz, elem] of [
      ['N', -0.5, 1.1, 0.2, 'N'],
      ['CA', 0, 0, 0, 'C'],
      ['C', 1.3, -0.4, 0.5, 'C'],
      ['O', 2.1, 0.4, 0.5, 'O'],
      ['CB', -0.4, -1.5, 1.1, 'C'],
    ] as const) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ${r.resn} A${String(r.seq).padStart(4)}    ${(r.x + dx).toFixed(3).padStart(8)}${(dy).toFixed(3).padStart(8)}${(dz).toFixed(3).padStart(8)}  1.00 20.00          ${elem}  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function fieldForPlan(plan: ReturnType<typeof planMlpField>, fill: number): MlpField {
  return {
    origin: [...plan.origin] as [number, number, number],
    spacing: plan.spacing,
    dimensions: [...plan.dimensions] as [number, number, number],
    values: new Float32Array(plan.totalVoxels).fill(fill),
  };
}

interface FakeJob {
  jobId: string;
  onProgress: (fraction: number) => void;
  resolve: (field: MlpField) => void;
  reject: (err: unknown) => void;
  cancelCalls: number;
  cancelled: boolean;
}

/** Controllable fake runner; `rejectOnCancel = false` simulates a stubborn worker. */
function makeFakeRunner(rejectOnCancel = false) {
  const jobs: FakeJob[] = [];
  const runner: MlpComputeRunner = ({ jobId }, { onProgress }) => {
    let resolve!: (f: MlpField) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<MlpField>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    void promise.catch(() => {});
    const rec: FakeJob = {
      jobId,
      onProgress,
      resolve,
      reject,
      cancelCalls: 0,
      cancelled: false,
    };
    jobs.push(rec);
    return {
      promise,
      cancel: () => {
        rec.cancelCalls += 1;
        rec.cancelled = true;
        if (rejectOnCancel) reject(mlpCancelledError());
      },
    };
  };
  return { jobs, runner };
}

function domainColoring(s: StudioSession): unknown {
  const sc = (
    s as unknown as {
      domain: { surfaceColoring: { layers: Record<string, { kind: string }>; activeLayerId?: string | null } };
    }
  ).domain.surfaceColoring;
  const layers = Object.values(sc.layers).filter((l) => l.kind === 'hydrophobicity');
  const active = layers.find((l) => (l as { layerId?: string }).layerId === sc.activeLayerId) ?? layers[0];
  return active ?? { kind: 'none' };
}

beforeEach(() => {
  clearMlpGrids();
  resetMlpComputeStatusForTests();
});

afterEach(() => {
  clearMlpGrids();
  resetMlpComputeStatusForTests();
});

describe('Issue #66 chunked MLP numerical parity vs synchronous computeMlpField reference', () => {
  it('matches 1crn + mixed MSE/aromatic/polar/aliphatic/hydrogen fixture bit-for-bit (≤ 1e-5 required)', async () => {
    const crambin = loadCrambinMlpAtoms();
    const synthetic = makeMixedFixtureAtoms();
    // Use full 1crn (~327 atoms) for grid geometry + synthetic subset spanning varied extents.
    const combined: MlpAtomInput[] = [
      ...crambin,
      ...synthetic.map((a) => ({ ...a, x: a.x + 42, y: a.y + 31, z: a.z - 27 })),
    ];

    for (const opts of [
      {},
      { spacing: 0.7, gridMargin: 6.5, maxDistance: 4.5 },
      { spacing: 1.3, gridMargin: 12, maxDistance: 6 },
    ]) {
      const reference = computeMlpField(combined, opts);
      const plan = planMlpField(combined, opts);
      const chunked = await runMlpFieldChunks({
        jobId: 'bench-parity',
        coords: plan.coords,
        weights: plan.weights,
        origin: plan.origin,
        dims: plan.dimensions,
        spacing: plan.spacing,
        maxDistance: plan.maxDistance,
      });
      expect(chunked.field.origin).toEqual(reference.origin);
      expect(chunked.field.dimensions).toEqual(reference.dimensions);
      expect(chunked.field.spacing).toBe(reference.spacing);
      const err = maxAbsDiff(chunked.field.values, reference.values);
      expect(err).toBeLessThanOrEqual(1e-5);
      // Bit-identical addition order guarantees identical content-addressed keys too.
      expect(err).toBe(0);
      expect(mlpGridStorageKey(chunked.field)).toBe(mlpGridStorageKey(reference));
    }
  });

  it('runs the exact worker message protocol with transferable done buffer and bounded monotonic progress', async () => {
    const atoms = makeMixedFixtureAtoms();
    const reference = computeMlpField(atoms);
    const plan = planMlpField(atoms);

    const responses: MlpWorkerResponse[] = [];
    const transferLists: Transferable[][] = [];
    const progressSeries: Array<[number, number]> = [];
    let controller!: (msg: MlpWorkerRequest) => void;
    controller = createMlpWorkerController(
      (msg, transfer) => {
        responses.push(msg);
        if (transfer) transferLists.push(transfer);
        if (msg.type === 'progress') progressSeries.push([msg.completed, msg.total]);
      },
    );

    controller({
      type: 'start',
      jobId: 'proto-1',
      coords: plan.coords,
      weights: plan.weights,
      origin: plan.origin,
      dims: plan.dimensions,
      spacing: plan.spacing,
      maxDistance: plan.maxDistance,
    });

    await vi.waitFor(() => {
      expect(responses.some((m) => m.type === 'done')).toBe(true);
    });

    const done = responses.find((m) => m.type === 'done')!;
    expect(done.type).toBe('done');
    if (done.type !== 'done') return;
    expect(done.values).toBeInstanceOf(Float32Array);
    expect(transferLists.some((list) => list.includes(done.values.buffer))).toBe(true);
    expect(done.dims).toEqual(reference.dimensions);
    expect(done.origin).toEqual(reference.origin);
    expect(maxAbsDiff(done.values, reference.values)).toBe(0);

    expect(progressSeries.length).toBeGreaterThan(2);
    expect(progressSeries.length).toBeLessThanOrEqual(MLP_MAX_PROGRESS_CHUNKS);
    let prev = 0;
    for (const [completed, total] of progressSeries) {
      expect(completed).toBeGreaterThan(prev);
      expect(total).toBe(reference.dimensions[0] * reference.dimensions[1] * reference.dimensions[2]);
      prev = completed;
    }
    expect(prev).toBe(reference.dimensions[0] * reference.dimensions[1] * reference.dimensions[2]);
  });

  it('supports cooperative worker cancellation between chunks (cancel posted while progress arrives)', async () => {
    const atoms = makeMixedFixtureAtoms();
    const plan = planMlpField(atoms, { spacing: 0.5, gridMargin: 8 });
    const posted: MlpWorkerResponse[] = [];
    let handler!: (msg: MlpWorkerRequest) => void;
    let cancelledAfterProgress = 0;
    handler = createMlpWorkerController((msg) => {
      posted.push(msg);
      if (msg.type === 'progress') {
        cancelledAfterProgress += 1;
        if (cancelledAfterProgress === 2) {
          // Simulate main thread posting cancel on the worker message queue.
          queueMicrotask(() => handler({ type: 'cancel', jobId: msg.jobId }));
        }
      }
    });
    handler({
      type: 'start',
      jobId: 'cancel-proto',
      coords: plan.coords,
      weights: plan.weights,
      origin: plan.origin,
      dims: plan.dimensions,
      spacing: plan.spacing,
      maxDistance: plan.maxDistance,
    });

    await vi.waitFor(() => {
      expect(posted.some((m) => m.type === 'error')).toBe(true);
    });
    expect(posted.some((m) => m.type === 'done')).toBe(false);
    const err = posted.find((m) => m.type === 'error');
    expect(err && err.type === 'error' && err.cancelled).toBe(true);
    // Stops promptly after cancellation rather than emitting all progress ticks.
    expect(cancelledAfterProgress).toBeLessThan(MLP_MAX_PROGRESS_CHUNKS / 2);
  });
});

describe('Issue #66 MLP compute runner client (worker transfer, termination and fallback)', () => {
  it('transfers packed buffers to worker, filters jobId, and terminates on done', async () => {
    const atoms = makeMixedFixtureAtoms().slice(0, 30);
    const plan = planMlpField(atoms);
    let fake: MlpWorkerLike & {
      posted: Array<{ msg: MlpWorkerRequest; transfer?: Transferable[] }>;
      terminated: number;
    };
    fake = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      posted: [],
      terminated: 0,
      postMessage(msg, transfer) {
        this.posted.push({ msg, ...(transfer ? { transfer } : {}) });
      },
      terminate() {
        this.terminated += 1;
      },
    };

    const runner = createMlpComputeRunner({ workerFactory: () => fake });
    const fractions: number[] = [];
    const run = runner({ jobId: 'client-1', plan }, { onProgress: (f) => fractions.push(f) });
    expect(fake.posted).toHaveLength(1);
    expect(fake.posted[0]!.transfer).toEqual([plan.coords.buffer, plan.weights.buffer]);

    // Wrong jobId messages are ignored.
    fake.onmessage?.({
      data: { type: 'progress', jobId: 'other-job', completed: 1, total: 2 },
    });
    expect(fractions).toEqual([]);

    fake.onmessage?.({ data: { type: 'progress', jobId: 'client-1', completed: 1, total: 4 } });
    fake.onmessage?.({ data: { type: 'progress', jobId: 'client-1', completed: 3, total: 4 } });
    const values = new Float32Array(plan.totalVoxels).fill(3.5);
    fake.onmessage?.({
      data: {
        type: 'done',
        jobId: 'client-1',
        values,
        origin: plan.origin,
        dims: plan.dimensions,
        spacing: plan.spacing,
      },
    });
    const field = await run.promise;
    expect(fractions).toEqual([0.25, 0.75]);
    expect(field.values).toBe(values);
    expect(fake.terminated).toBe(1);

    // Post-done messages from a terminated worker are ignored.
    fake.onmessage?.({ data: { type: 'progress', jobId: 'client-1', completed: 4, total: 4 } });
    expect(fractions).toEqual([0.25, 0.75]);
  });

  it('cancel() terminates worker immediately, rejects AbortError and ignores a late done message', async () => {
    const plan = planMlpField(makeMixedFixtureAtoms().slice(0, 20));
    const fake: MlpWorkerLike & { terminated: number } = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      terminated: 0,
      postMessage() {},
      terminate() {
        this.terminated += 1;
      },
    };
    const runner = createMlpComputeRunner({ workerFactory: () => fake });
    const run = runner({ jobId: 'cancel-client', plan }, { onProgress: () => {} });
    const settled: string[] = [];
    void run.promise.then(
      () => settled.push('resolved'),
      (err) => settled.push((err as Error).name),
    );
    run.cancel();
    // Simulate a buggy worker still delivering done after cancel.
    fake.onmessage?.({
      data: {
        type: 'done',
        jobId: 'cancel-client',
        values: new Float32Array(plan.totalVoxels),
        origin: plan.origin,
        dims: plan.dimensions,
        spacing: plan.spacing,
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(fake.terminated).toBe(1);
    expect(settled).toEqual(['AbortError']);
  });

  it('falls back to cooperative main-thread chunks when Worker is unavailable', async () => {
    const atoms = makeMixedFixtureAtoms().slice(0, 40);
    const reference = computeMlpField(atoms);
    const plan = planMlpField(atoms);
    const runner = createMlpComputeRunner({
      workerFactory: () => null,
      yieldControl: () => Promise.resolve(),
    });
    const fractions: number[] = [];
    const run = runner({ jobId: 'inline-1', plan }, { onProgress: (f) => fractions.push(f) });
    const field = await run.promise;
    expect(field.dimensions).toEqual(reference.dimensions);
    expect(maxAbsDiff(field.values, reference.values)).toBe(0);
    expect(fractions.length).toBeGreaterThan(1);
    for (let i = 1; i < fractions.length; i++) {
      expect(fractions[i]!).toBeGreaterThanOrEqual(fractions[i - 1]!);
    }
  });
});

describe('Issue #66 StudioSession MLP worker staleness guards & cancellation', () => {
  it('rapid A then B supersedes A: A worker cancelled immediately and late A result never applied', async () => {
    const fake = makeFakeRunner(false); // stubborn A ignores cancel and resolves late
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'abtest');

    const promiseA = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    expect(fake.jobs).toHaveLength(1);
    fake.jobs[0]!.onProgress(0.5);
    const progressA = s.getMlpComputeStatus().progress;
    expect(progressA).toBe(0.5);

    const promiseB = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    expect(fake.jobs).toHaveLength(2);
    expect(fake.jobs[0]!.cancelCalls).toBeGreaterThanOrEqual(1);

    // B finishes first and applies.
    const fillB = 7.25;
    fake.jobs[1]!.resolve(fieldForPlan(planMlpField(makeSessionPdbAtoms(s)), fillB));
    await promiseB;
    const afterB = domainColoring(s);
    expect(afterB).toMatchObject({ kind: 'hydrophobicity' });
    const keyB = (afterB as { fieldKey: string }).fieldKey;
    expect(getMlpGrid(keyB)!.values[0]).toBeCloseTo(fillB, 5);

    // Now stubborn A resolves late — must be dropped without writing a new grid or changing coloring.
    const committedBefore = s.getMlpComputeDebugStats().committed;
    fake.jobs[0]!.resolve(fieldForPlan(planMlpField(makeSessionPdbAtoms(s)), -99));
    await expect(promiseA).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.getMlpComputeDebugStats().committed).toBe(committedBefore);
    expect(domainColoring(s)).toEqual(afterB);
    expect((domainColoring(s) as { fieldKey: string }).fieldKey).toBe(keyB);
  });

  it('ignores late progress from a superseded job and keeps progress monotonic with duplicate/out-of-order ticks', async () => {
    const fake = makeFakeRunner(true);
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'prog');

    const observedByJob = new Map<string, number[]>();
    const unsub = useMlpComputeStatusStore.subscribe((st) => {
      if (st.status.phase === 'running' && st.status.jobId) {
        const arr = observedByJob.get(st.status.jobId) ?? [];
        arr.push(st.status.progress);
        observedByJob.set(st.status.jobId, arr);
      }
    });
    const pA = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    const jobA = fake.jobs[0]!;
    jobA.onProgress(0.1);
    jobA.onProgress(0.4);
    jobA.onProgress(0.4);
    jobA.onProgress(0.2);
    jobA.onProgress(0.85);
    jobA.onProgress(0.5);
    jobA.onProgress(Number.NaN);

    const pB = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    const jobB = fake.jobs[1]!;
    // Stale job A emits progress after B started: ignored.
    jobA.onProgress(0.99);
    expect(s.getMlpComputeStatus().jobId).toBe(jobB.jobId);
    expect(s.getMlpComputeStatus().progress).toBe(0);
    jobB.onProgress(0.3);
    jobB.onProgress(0.2);
    jobB.onProgress(0.6);

    jobB.resolve(fieldForPlan(planMlpField(makeSessionPdbAtoms(s)), 2));
    await pB;
    await expect(pA).rejects.toMatchObject({ name: 'AbortError' });
    unsub();

    expect(observedByJob.size).toBe(2);
    for (const series of observedByJob.values()) {
      for (let i = 1; i < series.length; i++) {
        expect(series[i]!).toBeGreaterThanOrEqual(series[i - 1]!);
      }
    }
    const seriesA = observedByJob.get(jobA.jobId)!;
    expect(Math.max(...seriesA)).toBeCloseTo(0.85, 6);
    const seriesB = observedByJob.get(jobB.jobId)!;
    expect(Math.max(...seriesB)).toBeCloseTo(0.6, 6);
  });

  it('cancel mid-run terminates worker, clears progress, writes no grid and leaves surfaceColoring unchanged', async () => {
    const fake = makeFakeRunner(false); // even if fake later resolves, token invalid
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'cancel-me');
    await s.setHydrophobicitySurface({ scaleId: 'kyte-doolittle-1982' });
    const beforeColoring = domainColoring(s);
    const beforeStats = s.getMlpComputeDebugStats();

    const p = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    expect(s.getMlpComputeStatus().phase).toBe('running');
    s.cancelMlpCompute();
    expect(fake.jobs[0]!.cancelCalls).toBe(1);
    expect(s.getMlpComputeStatus().phase).toBe('idle');
    expect(s.getMlpComputeStatus().progress).toBe(0);
    expect(s.getMlpComputeDebugStats().activeJobId).toBeNull();

    fake.jobs[0]!.resolve(fieldForPlan(planMlpField(makeSessionPdbAtoms(s)), 42));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(domainColoring(s)).toEqual(beforeColoring);
    expect(s.getMlpComputeDebugStats().committed).toBe(beforeStats.committed);
  });

  it('deleting the target object mid-run cancels/drops result and writes no grid', async () => {
    const fake = makeFakeRunner(false);
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'del-me');
    const objId = (s.getView().objects[0] as { id: string }).id;
    const fieldPlan = planMlpField(makeSessionPdbAtoms(s));

    const p = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    await s.deleteTarget({ kind: 'object', objectId: objId });
    expect(s.getMlpComputeDebugStats().activeJobId).toBeNull();

    fake.jobs[0]!.resolve(fieldForPlan(fieldPlan, 5));
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.getMlpComputeDebugStats().committed).toBe(0);
    expect(domainColoring(s)).toEqual({ kind: 'none' });
  });

  it('newProject and openProjectText mid-run invalidate even identical-revision objects via projectEpoch', async () => {
    const fake = makeFakeRunner(false);
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'epoch');
    const savedJson = s.serializeCurrentProjectJson().json;
    const atomsSnapshot = makeSessionPdbAtoms(s);

    // 1) openProjectText on identical serialized project (same object id, revision and selection).
    const p1 = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    await s.openProjectText(savedJson);
    fake.jobs[0]!.resolve(fieldForPlan(planMlpField(atomsSnapshot), 11));
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.getMlpComputeDebugStats().committed).toBe(0);

    // 2) newProject mid-run.
    const p2 = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    await s.newProject();
    fake.jobs[1]!.resolve(fieldForPlan(planMlpField(atomsSnapshot), 12));
    await expect(p2).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.getMlpComputeDebugStats().committed).toBe(0);
    expect(domainColoring(s)).toEqual({ kind: 'none' });
  });

  it('object revision bump or selection change mid-run drops stubborn late results', async () => {
    const fake = makeFakeRunner(false);
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'rev');
    const atomsSnapshot = makeSessionPdbAtoms(s);

    // Revision bump via structural removal command.
    const pRev = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    await s.executeCommand('remove name CB');
    expect(s.getMlpComputeDebugStats().activeJobId).toBeNull();
    fake.jobs[0]!.resolve(fieldForPlan(planMlpField(atomsSnapshot), 33));
    await expect(pRev).rejects.toMatchObject({ name: 'AbortError' });

    // Selection change via session selection API (fresh project for single-object target).
    await s.newProject();
    await s.openPdbText(makeSessionPdb(), 'sel2');
    const fieldPlan2 = planMlpField(makeSessionPdbAtoms(s));
    const pSel = s.setHydrophobicitySurface({ scaleId: 'mlp' });
    await Promise.resolve();
    await s.executeCommand('select resi 1');
    expect(s.getMlpComputeDebugStats().activeJobId).toBeNull();
    fake.jobs[1]!.resolve(fieldForPlan(fieldPlan2, 44));
    await expect(pSel).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.getMlpComputeDebugStats().committed).toBe(0);
  });

  it('enforces memory pre-check before allocation and posts no worker job when over budget', async () => {
    const fake = makeFakeRunner(true);
    const s = new StudioSession({ mlpComputeRunner: fake.runner });
    await s.openPdbText(makeSessionPdb(), 'budget');
    const beforeColoring = domainColoring(s);

    await expect(s.setHydrophobicitySurface({ scaleId: 'mlp', maxGridBytes: 64 })).rejects.toThrow(
      /MLP grid allocation rejected/,
    );
    let message = '';
    try {
      await s.setHydrophobicitySurface({ scaleId: 'mlp', maxGridBytes: 64 });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('Narrow the selection');
    expect(message.toLowerCase()).toContain('spacing');
    expect(fake.jobs).toHaveLength(0);
    expect(s.getMlpComputeStatus().phase).toBe('idle');
    expect(domainColoring(s)).toEqual(beforeColoring);
  });

  it('default session fallback (no Worker global in Node) produces reference-identical MLP field and key', async () => {
    const s = new StudioSession();
    await s.openPdbText(makeSessionPdb(), 'default-mlp');
    const status = await s.setHydrophobicitySurface({ scaleId: 'mlp' });
    expect(status.active).toBe(true);
    const coloring = domainColoring(s) as { fieldKey: string };
    const obj = (s as unknown as { domain: { objects: Array<{ atoms: AtomRecordLike[] }> } }).domain.objects[0]!;
    const expected = computeMlpField(obj.atoms.filter((a) => a.isPolymer && !a.isSolvent));
    expect(mlpGridStorageKey(getMlpGrid(coloring.fieldKey)!)).toBe(mlpGridStorageKey(expected));
    expect(s.getMlpComputeDebugStats().committed).toBe(1);
  });
});

type AtomRecordLike = {
  isPolymer?: boolean;
  isSolvent?: boolean;
  x: number;
  y: number;
  z: number;
  resn: string;
  name: string;
  elem?: string;
};

function makeSessionPdbAtoms(s: StudioSession): Array<{
  isPolymer?: boolean;
  isSolvent?: boolean;
  x: number;
  y: number;
  z: number;
  resn: string;
  name: string;
  elem?: string;
}> {
  const d = (s as unknown as { domain: { objects: Array<{ atoms: AtomRecordLike[] }> } }).domain;
  return d.objects[0]!.atoms.filter((a) => a.isPolymer && !a.isSolvent);
}
