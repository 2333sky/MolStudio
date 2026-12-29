import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildClipPlaneParam,
  clippingNearActive,
  normalizeClipping,
} from '@/domain/clipping';
import type { ClippingSettings } from '@/domain/types';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { makeAdapterFixture, type AdapterFixture } from './adapter-harness';

const R_SURF = 'ms/proj/o1/surface/rep';
const R_CART = 'ms/proj/o1/cartoon/rep';
const R_OVER = 'ms/proj/o1/surface/overpaint';
const R_COMP = 'ms/proj/o1/surface/comp';
const C_SURF = 'ms/proj/o1/surface-coloring/rep';
const H_SURF = 'ms/proj/o2/surface/rep';
const HC_SURF = 'ms/proj/o2/surface-coloring/rep';

interface ManualCommit {
  refs: string[];
  resolve: () => void;
  reject: (err: unknown) => void;
}

function setupControllableCommits(f: AdapterFixture) {
  const mode: { value: 'resolve' | 'reject' | 'manual'; bumpGeometry: boolean } = {
    value: 'resolve',
    bumpGeometry: false,
  };
  const commits: { refs: string[] }[] = [];
  const manual: ManualCommit[] = [];
  const cells = f.plugin.state.data.cells;

  f.plugin.state.data.build = () => {
    let currentRef = '';
    const touched: string[] = [];
    const builder: any = {
      to(ref: string) {
        currentRef = ref;
        return builder;
      },
      update(paramsOrFn: any) {
        const cell = cells.get(currentRef);
        if (cell && currentRef) {
          const oldParams = cell.transform?.params ?? {};
          const next = typeof paramsOrFn === 'function' ? paramsOrFn(oldParams) : paramsOrFn;
          cells.set(currentRef, { ...cell, transform: { ...cell.transform, params: next ?? oldParams } });
          if (!touched.includes(currentRef)) touched.push(currentRef);
        }
        return builder;
      },
      apply() {
        return builder;
      },
      delete(ref: string) {
        cells.delete(ref);
        return builder;
      },
      commit() {
        commits.push({ refs: [...touched] });
        if (mode.value === 'manual') {
          let resolve!: () => void;
          let reject!: (err: unknown) => void;
          const promise = new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          manual.push({ refs: [...touched], resolve, reject });
          return promise;
        }
        if (mode.value === 'reject') return Promise.reject(new Error('injected Mol* commit failure'));
        if (mode.bumpGeometry) {
          for (const ref of touched) {
            const cell = cells.get(ref);
            if (cell?.obj?.data?.repr) cell.obj.data.repr.geometryVersion++;
          }
        }
        return Promise.resolve();
      },
    };
    return builder;
  };
  return { mode, commits, manual };
}

function seedRepCell(f: AdapterFixture, ref: string, index: number): void {
  f.plugin.state.data.cells.set(ref, {
    transform: {
      ref,
      params: {
        type: { name: 'x', params: { alpha: 1 } },
        colorTheme: { name: 'uniform', params: { value: 0xff0000 } },
      },
    },
    obj: { data: { repr: { geometryVersion: 10, renderObjects: [{ id: 500 + index }] } } },
  });
}

function seedScene(f: AdapterFixture): void {
  seedRepCell(f, R_SURF, 1);
  seedRepCell(f, R_CART, 2);
  seedRepCell(f, R_OVER, 3);
  seedRepCell(f, R_COMP, 4);
  seedRepCell(f, C_SURF, 5);
  seedRepCell(f, H_SURF, 6);
  seedRepCell(f, HC_SURF, 7);
  (f.adapter as any).objectNodes.set('o1', {
    visible: true,
    kinds: {
      surface: { refs: [R_SURF, R_OVER, R_COMP], signature: 'a', colorSignature: 'c', overpaintRef: R_OVER },
      cartoon: { refs: [R_CART], signature: 'b', colorSignature: 'd', overpaintRef: null },
    },
  });
  (f.adapter as any).objectNodes.set('o2', {
    visible: false,
    kinds: {
      surface: { refs: [H_SURF], signature: 'e', colorSignature: 'e', overpaintRef: null },
    },
  });
  (f.adapter as any).coloringNodes.set('o1', {
    objectId: 'o1',
    compRef: 'ms/proj/o1/surface-coloring/comp',
    repRef: C_SURF,
    geometrySig: 'g1',
    colorSig: 'c1',
  });
  (f.adapter as any).coloringNodes.set('o2', {
    objectId: 'o2',
    compRef: 'ms/proj/o2/surface-coloring/comp',
    repRef: HC_SURF,
    geometrySig: 'g2',
    colorSig: 'c2',
  });
  (f.adapter as any).objectVisible.set('o1', true);
  (f.adapter as any).objectVisible.set('o2', false);
}

const clip6 = (near: number, far: number): ClippingSettings =>
  normalizeClipping({ enabled: near > 0 || far > 0, mode: 'slab', near, far, nearActive: near > 0, farActive: far > 0 });

function clipOf(f: AdapterFixture, ref: string): any {
  return f.plugin.state.data.cells.get(ref).transform.params.type.params.clip;
}

function frameQueue() {
  let id = 0;
  const map = new Map<number, FrameRequestCallback>();
  return {
    request: (cb: FrameRequestCallback) => {
      const handle = ++id;
      map.set(handle, cb);
      return handle;
    },
    cancel: (handle: number) => {
      map.delete(handle);
    },
    size: () => map.size,
    step: () => {
      const list = [...map.values()];
      map.clear();
      for (const cb of list) cb(100);
    },
  };
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe('MolstarAdapter batched transactional clipping', () => {
  let frames: ReturnType<typeof frameQueue>;

  beforeEach(() => {
    frames = frameQueue();
    vi.stubGlobal('requestAnimationFrame', frames.request);
    vi.stubGlobal('cancelAnimationFrame', frames.cancel);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('coalesces same-frame previews into one visible batch commit across normal and dedicated surface reps', async () => {
    const f = makeAdapterFixture();
    seedScene(f);
    const ctrl = setupControllableCommits(f);
    (f.adapter as any).clipping = clip6(5, 15);
    f.adapter.resetClippingPerfCounters();

    await f.adapter.previewClipping(clip6(8, 12));
    await f.adapter.previewClipping(clip6(9, 11));
    await f.adapter.previewClipping(clip6(10, 10));
    expect(ctrl.commits).toHaveLength(0);
    expect(frames.size()).toBe(1);

    frames.step();
    await flushMicrotasks();

    expect(ctrl.commits).toHaveLength(1);
    const committedRefs = ctrl.commits[0]!.refs;
    expect(committedRefs.sort()).toEqual([R_SURF, R_CART, C_SURF].sort());
    expect(committedRefs).not.toContain(R_OVER);
    expect(committedRefs).not.toContain(R_COMP);
    expect(committedRefs).not.toContain(H_SURF);
    expect(committedRefs).not.toContain(HC_SURF);

    const expected = buildClipPlaneParam(clip6(10, 10), f.camera.getSnapshot());
    expect(clipOf(f, R_SURF)).toEqual(expected);
    expect(clipOf(f, C_SURF)).toEqual(expected);

    const perf = f.adapter.getClippingPerfCounters();
    expect(perf.clipBatchCommits).toBe(1);
    expect(perf.normalRepCommits).toBe(1);
    expect(perf.dedicatedSurfaceCommits).toBe(1);
    expect(perf.normalRepNodeUpdates).toBe(2);
    expect(perf.dedicatedSurfaceNodeUpdates).toBe(1);
    expect(perf.geometryRebuilds).toBe(0);
    expect(perf.summary.count).toBe(1);
    expect(perf.summary.mean).toBeGreaterThanOrEqual(0);
    expect(perf.summary.p95).toBeGreaterThanOrEqual(0);
    expect(perf.summary.max).toBeGreaterThanOrEqual(perf.summary.p95 - 1e-6);
  });

  it('records appliedClipSignatures only after commit succeeds and retries after failure', async () => {
    const f = makeAdapterFixture();
    seedScene(f);
    const ctrl = setupControllableCommits(f);
    f.adapter.resetClippingPerfCounters();

    // Deferred success path.
    ctrl.mode.value = 'manual';
    await f.adapter.previewClipping(clip6(7, 11));
    frames.step();
    await flushMicrotasks();
    expect(ctrl.manual).toHaveLength(1);
    const sigBefore = JSON.stringify(clipOf(f, R_SURF));
    expect((f.adapter as any).appliedClipSignatures.get(R_SURF)).toBeUndefined();

    ctrl.mode.value = 'resolve';
    ctrl.manual[0]!.resolve();
    await flushMicrotasks();
    expect((f.adapter as any).appliedClipSignatures.get(R_SURF)).toBe(sigBefore);
    expect(f.adapter.getClippingPerfCounters().clipBatchCommits).toBe(1);

    // Rejected commit leaves applied signature at previous value and dirty for retry.
    const previousApplied = (f.adapter as any).appliedClipSignatures.get(R_SURF);
    ctrl.mode.value = 'reject';
    await f.adapter.previewClipping(clip6(3, 9));
    frames.step();
    await flushMicrotasks();
    expect((f.adapter as any).appliedClipSignatures.get(R_SURF)).toBe(previousApplied);
    expect(f.adapter.getClippingPerfCounters().clipCommitFailures).toBe(1);
    // One bounded auto-retry frame is queued; resolving it applies and commits.
    expect(frames.size()).toBe(1);
    ctrl.mode.value = 'resolve';
    frames.step();
    await flushMicrotasks();
    const retryExpected = JSON.stringify(buildClipPlaneParam(clip6(3, 9), f.camera.getSnapshot()));
    expect(JSON.stringify(clipOf(f, R_SURF))).toBe(retryExpected);
    expect((f.adapter as any).appliedClipSignatures.get(R_SURF)).toBe(retryExpected);
    expect(f.adapter.getClippingPerfCounters().clipCommitFailures).toBe(1);

    // Persistent failure stops after one auto retry, explicit retryPendingClip recovers.
    ctrl.mode.value = 'reject';
    await f.adapter.previewClipping(clip6(4, 8));
    frames.step();
    await flushMicrotasks();
    frames.step(); // auto retry fails again
    await flushMicrotasks();
    expect(frames.size()).toBe(0);
    const failedCount = ctrl.commits.length;
    ctrl.mode.value = 'resolve';
    const retried = await f.adapter.retryPendingClip();
    expect(retried.ok).toBe(true);
    expect(ctrl.commits.length).toBe(failedCount + 1);
    const explicitExpected = JSON.stringify(buildClipPlaneParam(clip6(4, 8), f.camera.getSnapshot()));
    expect((f.adapter as any).appliedClipSignatures.get(R_SURF)).toBe(explicitExpected);
  });

  it('commitClippingNow cancels pending rAF and never loses final drag position', async () => {
    const f = makeAdapterFixture();
    seedScene(f);
    const ctrl = setupControllableCommits(f);
    (f.adapter as any).clipping = clip6(5, 12);

    await f.adapter.previewClipping(clip6(8, 12));
    await f.adapter.previewClipping(clip6(12, 12));
    expect(frames.size()).toBe(1);

    const outcome = await f.adapter.commitClippingNow(clip6(18, 6));
    expect(outcome.ok).toBe(true);
    expect(frames.size()).toBe(0);
    const expectedFinal = buildClipPlaneParam(clip6(18, 6), f.camera.getSnapshot());
    expect(clipOf(f, R_SURF)).toEqual(expectedFinal);
    expect(clipOf(f, C_SURF)).toEqual(expectedFinal);
    expect((f.adapter as any).clipPreview).toBeNull();

    // Stepping leftover frames does nothing; next project with same clip is a no-op.
    const countAfter = ctrl.commits.length;
    frames.step();
    (f.adapter as any).applyCameraProjection();
    (f.adapter as any).syncClippingPlanes();
    await flushMicrotasks();
    expect(ctrl.commits.length).toBe(countAfter);
    expect(clipOf(f, R_SURF)).toEqual(expectedFinal);
  });

  it('re-applies latest clip after hide-then-show and excludes hidden objects during preview', async () => {
    const f = makeAdapterFixture();
    seedScene(f);
    setupControllableCommits(f);
    (f.adapter as any).clipping = clip6(6, 14);
    (f.adapter as any).syncClippingPlanes();
    await flushMicrotasks();
    const initialHiddenSubmitted = (f.adapter as any).lastSubmittedClipSig.get(H_SURF);
    expect(initialHiddenSubmitted).toBeUndefined();

    // While hidden, clip changes only visible reps.
    await f.adapter.commitClippingNow(clip6(9, 12));
    expect((f.adapter as any).lastSubmittedClipSig.get(H_SURF)).toBeUndefined();
    expect((f.adapter as any).lastSubmittedClipSig.get(HC_SURF)).toBeUndefined();

    // Show hidden object and its coloring rep: they receive the current clip.
    (f.adapter as any).objectVisible.set('o2', true);
    (f.adapter as any).objectNodes.get('o2').visible = true;
    (f.adapter as any).syncClippingPlanes();
    await flushMicrotasks();
    const shownExpected = buildClipPlaneParam(clip6(9, 12), f.camera.getSnapshot());
    expect(clipOf(f, H_SURF)).toEqual(shownExpected);
    expect(clipOf(f, HC_SURF)).toEqual(shownExpected);
    expect(clippingNearActive(clip6(9, 12))).toBe(true);
  });

  it('counts geometryRebuilds from repr geometryVersion/renderObject identity changes', async () => {
    const f = makeAdapterFixture();
    seedScene(f);
    const ctrl = setupControllableCommits(f);
    f.adapter.resetClippingPerfCounters();

    ctrl.mode.bumpGeometry = true;
    await f.adapter.commitClippingNow(clip6(7, 13));
    expect(f.adapter.getClippingPerfCounters().geometryRebuilds).toBe(3); // R_SURF, R_CART, C_SURF
    ctrl.mode.bumpGeometry = false;
    await f.adapter.commitClippingNow(clip6(8, 13));
    expect(f.adapter.getClippingPerfCounters().geometryRebuilds).toBe(3);
    expect(f.adapter.getClippingPerfCounters().summary.count).toBe(2);
    f.adapter.resetClippingPerfCounters();
    const reset = f.adapter.getClippingPerfCounters();
    expect(reset.clipBatchCommits).toBe(0);
    expect(reset.geometryRebuilds).toBe(0);
    expect(reset.summary).toEqual({ count: 0, mean: 0, p95: 0, max: 0 });
  });

  it('cancels pending preview on cancelClippingPreview and on unmount without late signature writes', async () => {
    const f = makeAdapterFixture();
    seedScene(f);
    const ctrl = setupControllableCommits(f);
    (f.adapter as any).clipping = clip6(5, 15);

    await f.adapter.previewClipping(clip6(11, 13));
    expect(frames.size()).toBe(1);
    await f.adapter.cancelClippingPreview();
    expect(frames.size()).toBe(0);
    expect((f.adapter as any).clipPreview).toBeNull();

    // In-flight manual commit resolving after unmount must not repopulate caches.
    ctrl.mode.value = 'manual';
    await f.adapter.previewClipping(clip6(12, 14));
    frames.step();
    await flushMicrotasks();
    expect(ctrl.manual.length).toBeGreaterThanOrEqual(1);
    const inflight = ctrl.manual[ctrl.manual.length - 1]!;
    await f.adapter.unmount();
    expect(frames.size()).toBe(0);
    (f.adapter as any).appliedClipSignatures.clear();
    inflight.resolve();
    await flushMicrotasks();
    expect((f.adapter as any).appliedClipSignatures.size).toBe(0);
  });
});
