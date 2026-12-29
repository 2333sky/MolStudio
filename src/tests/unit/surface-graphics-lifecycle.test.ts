import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/persistence/surfaceGrids', () => ({
  saveEsGridToCache: vi.fn(async () => true),
  loadEsGridFromCache: vi.fn(async () => null),
  saveMlpGridToCache: vi.fn(async () => true),
  loadMlpGridFromCache: vi.fn(async () => null),
  deleteEsGridFromCache: vi.fn(async () => true),
  deleteMlpGridFromCache: vi.fn(async () => true),
}));

import { normalizeClipping } from '@/domain/clipping';
import { clearMlpGrids } from '@/domain/mlpField';
import type { ElectrostaticGridV1 } from '@/domain/electrostatics';
import type { ClippingSettings } from '@/domain/types';
import type { ViewerPort } from '@/engine/types';
import { SurfaceService } from '@/graphics/surface/surfaceService';
import { electrostaticGridStore } from '@/graphics/electrostatics/sampling';
import { clearHydrophobicityKdAtoms } from '@/graphics/surfaceProperties/hydrophobicity/colorThemes';
import { StudioSession } from '@/stores/session';
import { addRecord, atom, makeAdapterFixture } from './adapter-harness';

function makePdb(): string {
  const rows: string[] = [];
  let serial = 1;
  for (const [resi, dx] of [['1', 0], ['2', 3.8]] as const) {
    for (const [name, ox, oy] of [['N', 0, 0], ['CA', 1.5, 0], ['C', 2.5, 1.2], ['O', 3.5, 1.0]] as const) {
      rows.push(
        `ATOM  ${String(serial++).padStart(5)}  ${name.padEnd(3)} ALA A${resi.padStart(4)}    ${(dx + ox).toFixed(3).padStart(8)}${oy.toFixed(3).padStart(8)}${(0).toFixed(3).padStart(8)}  1.00 20.00          C  `,
      );
    }
  }
  return rows.join('\n') + '\nEND\n';
}

function makeFakeViewer() {
  const target: Record<string, any> = {
    mount: vi.fn(async () => {}),
    unmount: vi.fn(async () => {}),
    previewClipping: vi.fn(async () => ({ ok: true, committed: false })),
    commitClippingNow: vi.fn(async () => ({ ok: true, committed: true })),
    cancelClippingPreview: vi.fn(async () => ({ ok: true })),
  };
  const viewer = new Proxy(target, {
    get(obj, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop in obj) return obj[prop];
      if (prop === 'then') return undefined;
      return () => undefined;
    },
  }) as unknown as ViewerPort;
  return { viewer, target };
}

const clip6 = (near: number, far: number): ClippingSettings =>
  normalizeClipping({ enabled: true, mode: 'slab', near, far, nearActive: true, farActive: true });

afterEach(() => {
  electrostaticGridStore.clear();
  clearHydrophobicityKdAtoms();
  clearMlpGrids();
});

describe('surface/graphics/clipping lifecycle cleanup (issue #72 AC3)', () => {
  it('StudioSession repeated mount/mutate/dispose (4 cycles) leaves zero listeners and no post-dispose effects', async () => {
    for (let cycle = 0; cycle < 4; cycle++) {
      const fake = makeFakeViewer();
      const session = new StudioSession({ createViewer: async () => fake.viewer });
      expect(((session as any).listeners as Set<unknown>).size).toBe(0);
      await session.mountViewer({} as HTMLElement);
      await session.openPdbText(makePdb(), `mol-${cycle}`);

      const listener = vi.fn();
      const unsubscribe = session.subscribe(listener);
      expect(((session as any).listeners as Set<unknown>).size).toBe(1);

      await session.setClipping(clip6(4 + cycle, 20));
      await session.previewClipping(clip6(5 + cycle, 21));
      session.updateGraphicsSettings({ background: { color: '#123456' } });
      session.applyGraphicsPreset('chimerax-soft');
      expect(listener.mock.calls.length).toBeGreaterThan(0);
      expect(fake.target.commitClippingNow).toHaveBeenCalled();

      const previewActiveBeforeDispose = (session as any).clippingController.hasActivePreview() as boolean;
      session.dispose();
      session.dispose(); // idempotent
      unsubscribe();
      await Promise.resolve();

      expect(previewActiveBeforeDispose).toBe(true);
      expect(((session as any).listeners as Set<unknown>).size).toBe(0);
      expect((session as any).clippingController.hasActivePreview()).toBe(false);
      expect(fake.target.cancelClippingPreview).toHaveBeenCalled();

      const projectWithoutSavedAt = () => {
        const parsed = JSON.parse(session.serializeCurrentProjectJson().json);
        delete parsed.savedAt;
        return JSON.stringify(parsed);
      };
      const snapshotAfterDispose = projectWithoutSavedAt();
      const listenerCalls = listener.mock.calls.length;
      const commitCalls = fake.target.commitClippingNow.mock.calls.length;
      fake.target.previewClipping.mockClear();

      await session.setClipping(clip6(9, 30));
      await session.previewClipping(clip6(9, 30));
      session.updateGraphicsSettings({ background: { color: '#ff0000' } });
      session.applyGraphicsPreset('classic' as any);
      session.setLightingPreset('soft' as any);

      expect(projectWithoutSavedAt()).toBe(snapshotAfterDispose);
      expect(listener.mock.calls.length).toBe(listenerCalls);
      expect(fake.target.commitClippingNow.mock.calls.length).toBe(commitCalls);
      expect(fake.target.previewClipping).not.toHaveBeenCalled();
    }
  });

  it('subscriptions added after dispose or via independent services never accumulate across cycles', () => {
    for (let cycle = 0; cycle < 4; cycle++) {
      const domain = {
        objects: [],
        surfaceColoring: { kind: 'layers', layers: {}, activeLayerId: null },
      } as any;
      const runDomainMutation = vi.fn(() => true);
      const service = new SurfaceService({
        getDomain: () => domain,
        runDomainMutation,
        getViewer: () => null,
        publish: () => {},
        scheduleViewerSync: () => {},
        syncFieldOwnership: () => {},
        getProjectEpoch: () => 1,
        getElectrostaticsFingerprintForObject: () => null,
        setMlpComputeStatus: () => {},
        getMlpComputeStatus: () => ({ phase: 'idle', jobId: null, progress: 0 }) as any,
      });
      service.dispose();
      service.dispose();
      void service.updateSurfaceLayer('l1', { visible: false });
      void service.setSurfaceLayerVisible('l1', false);
      void service.setSurfaceLayerActive('l1');
      void service.removeSurfaceLayer('l1');
      void service.clearSurfaceLayers();
      service.setSurfaceLayerVisible('l1', false);
      expect(runDomainMutation).not.toHaveBeenCalled();

      service.attach();
      service.setSurfaceLayerVisible('l1', false);
      expect(runDomainMutation).toHaveBeenCalledTimes(1);
      service.dispose();
    }
  });

  it('SurfaceRenderer/MolstarAdapter attach -> surface Mol* nodes -> unmount cycles leave 0 nodes and 0 subscriptions', async () => {
    const COMP_REF = 'ms/proj/1hsg/surface-coloring/legacy-surface/comp';
    const REP_REF = 'ms/proj/1hsg/surface-coloring/legacy-surface/rep';
    const DOMAIN_REP_REF = 'ms/proj/1hsg/rep/surface';

    const grid: ElectrostaticGridV1 = {
      formatVersion: 1,
      origin: [-5, -5, -5],
      spacing: [5, 5, 5],
      dimensions: [2, 2, 2],
      units: 'kT/e',
      values: [-2, -1, 0, 1, 1, 2, 3, 4],
      structureFingerprint: 'sha256:lifecycle',
      prepParams: {},
      solver: { name: 'APBS', version: '3.5.0', parameters: {} },
      createdAt: '2026-01-01T00:00:00Z',
      cacheKey: 'lifecycle-cache-key',
    };

    const proj = {
      objects: [{ objectId: '1hsg', visible: true }],
      overlays: [],
      measurements: [],
      background: '#ffffff',
      lighting: 'classic',
      clipping: { enabled: false, mode: 'slab', near: 10, far: 30 },
      cameraMode: 'perspective',
      stickRadius: 0.2,
    } as any;

    for (let cycle = 0; cycle < 4; cycle++) {
      const f = makeAdapterFixture();
      const adapter = f.adapter as any;
      const cells: Map<string, any> = (f.plugin as any).state.data.cells;
      const unsubscribeSpy = vi.fn();
      adapter.interactionSubs.push({ unsubscribe: unsubscribeSpy });

      const atoms = [{ ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false }];
      addRecord(f.adapter, '1hsg', atoms);
      cells.set(DOMAIN_REP_REF, {
        transform: {
          ref: DOMAIN_REP_REF,
          params: {
            type: { name: 'molecular-surface', params: { alpha: 1, probeRadius: 1.4 } },
            colorTheme: { name: 'uniform', params: { value: 0xff0000 } },
          },
        },
      });
      adapter.objectNodes.set('1hsg', {
        visible: true,
        kinds: { surface: { refs: [DOMAIN_REP_REF], signature: 'sig', colorSignature: 'csig' } },
      });
      adapter.surfaceColoring = {
        kind: 'electrostatics',
        fieldKey: 'es-lifecycle',
        objectIds: ['1hsg'],
        targetObjectId: '1hsg',
        paletteId: 'red-white-blue',
        domain: [-5, 5],
        offset: 1.4,
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 0.8,
        structureFingerprint: grid.structureFingerprint,
        sourceKind: 'solver',
      };
      electrostaticGridStore.putAs('es-lifecycle', grid);

      adapter.surfaceRenderer.attach();
      await adapter.syncSurfaceColoring(proj);

      expect(adapter.coloringNodes).toBeInstanceOf(Map);
      expect(adapter.coloringNodes.size).toBe(1);
      expect(cells.has(COMP_REF)).toBe(true);
      expect(cells.has(REP_REF)).toBe(true);

      // Mid-cycle SurfaceRenderer dispose drops tracked nodes and refuses stale syncs while detached.
      adapter.surfaceRenderer.dispose();
      expect(adapter.coloringNodes.size).toBe(0);
      await adapter.syncSurfaceColoring(proj);
      expect(adapter.coloringNodes.size).toBe(0);

      adapter.surfaceRenderer.attach();
      await adapter.syncSurfaceColoring(proj);
      expect(adapter.coloringNodes.size).toBe(1);

      (f.plugin as any).clear = async () => {
        for (const key of Array.from(cells.keys())) cells.delete(key);
      };
      (f.plugin as any).dispose = async () => {};
      await adapter.unmount();

      expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
      expect(adapter.interactionSubs).toHaveLength(0);
      expect(adapter.coloringNodes.size).toBe(0);
      expect([...cells.keys()].filter((k) => k.includes('surface-coloring'))).toHaveLength(0);
    }
  });
});
