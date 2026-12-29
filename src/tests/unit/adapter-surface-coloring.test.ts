import { hydrophobicitySurfaceLayers } from '@/domain/surfaceColoring';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KYTE_DOOLITTLE_SCALE_ID } from '@/domain/hydrophobicityScales';
import { clearMlpGrids, putMlpGrid } from '@/domain/mlpField';
import { normalizeClipping } from '@/domain/clipping';
import { normalizeSurfaceColoring, type SurfaceColoringState } from '@/domain/surfaceColoring';
import type { ElectrostaticGridV1 } from '@/domain/electrostatics';
import { electrostaticGridStore } from '@/graphics/electrostatics/sampling';
import { HYDROPHOBICITY_KD_THEME_NAME, HYDROPHOBICITY_MLP_THEME_NAME, clearHydrophobicityKdAtoms, getHydrophobicityKdIndexInfo } from '@/graphics/surfaceProperties/hydrophobicity/colorThemes';
import { ELECTROSTATICS_THEME_NAME } from '@/graphics/electrostatics/theme';
import { addRecord, atom, makeAdapterFixture, type AdapterFixture } from './adapter-harness';

const COMP_REF = 'ms/proj/1hsg/surface-coloring/legacy-surface/comp';
const REP_REF = 'ms/proj/1hsg/surface-coloring/legacy-surface/rep';
const DOMAIN_REP_REF = 'ms/proj/1hsg/rep/surface';
const DOMAIN_OVERPAINT_REF = 'ms/proj/1hsg/overpaint/surface';

function testGrid(): ElectrostaticGridV1 {
  return {
    formatVersion: 1,
    origin: [-5, -5, -5],
    spacing: [5, 5, 5],
    dimensions: [2, 2, 2],
    units: 'kT/e',
    values: [-2, -1, 0, 1, 1, 2, 3, 4],
    structureFingerprint: 'sha256:test',
    prepParams: {},
    solver: { name: 'APBS', version: '3.5.0', parameters: {} },
    createdAt: '2026-01-01T00:00:00Z',
    cacheKey: 'test-cache-key',
  };
}

function esColoring(overrides: Record<string, unknown> = {}): SurfaceColoringState {
  return normalizeSurfaceColoring({
    kind: 'electrostatics',
    fieldKey: 'es-field-1',
    objectIds: ['1hsg'],
    targetObjectId: '1hsg',
    paletteId: 'red-white-blue',
    domain: [-5, 5],
    offset: 1.4,
    surfaceType: 'molecular-surface',
    probeRadius: 1.4,
    opacity: 0.8,
    structureFingerprint: 'sha256:test',
    sourceKind: 'solver',
    ...overrides,
  });
}

function projFor(ids = ['1hsg']): any {
  return {
    objects: ids.map((objectId) => ({ objectId, visible: true })),
    overlays: [],
    measurements: [],
    background: '#ffffff',
    lighting: 'classic',
    clipping: { enabled: false, mode: 'slab', near: 10, far: 30 },
    cameraMode: 'perspective',
    stickRadius: 0.2,
  };
}

function seedDomainRep(f: AdapterFixture): void {
  f.plugin.state.data.cells.set(DOMAIN_REP_REF, {
    transform: {
      ref: DOMAIN_REP_REF,
      params: {
        type: { name: 'molecular-surface', params: { alpha: 1, probeRadius: 1.4 } },
        colorTheme: { name: 'uniform', params: { value: 0xff0000 } },
      },
    },
  });
  f.plugin.state.data.cells.set(DOMAIN_OVERPAINT_REF, {
    transform: {
      ref: DOMAIN_OVERPAINT_REF,
      params: { layers: [{ bundle: {}, color: 0x00ff00, clear: false }] },
    },
  });
  (f.adapter as any).objectNodes.set('1hsg', {
    visible: true,
    kinds: {
      surface: {
        refs: [DOMAIN_REP_REF],
        signature: 'sig',
        colorSignature: 'csig',
        overpaintRef: DOMAIN_OVERPAINT_REF,
      },
    },
  });
}

/** Rotate `[0,1,0]` by axis-angle (degrees), matching Mol* plane normal transform. */
function rotatePlaneNormal(rotation: { axis: number[]; angle: number }): [number, number, number] {
  const [kx, ky, kz] = rotation.axis as [number, number, number];
  const rad = (rotation.angle * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  // v = [0,1,0]; k × v = [-kz, 0, kx]; k·v = ky
  const dot = ky;
  return [
    (-kz * s) + kx * dot * (1 - c),
    1 * c + ky * dot * (1 - c),
    kx * s + kz * dot * (1 - c),
  ];
}

afterEach(() => {
  electrostaticGridStore.clear();
  clearHydrophobicityKdAtoms();
  clearMlpGrids();
});

describe('MolstarAdapter surface coloring & camera clip planes', () => {
  it('renders ES coloring on a dedicated rep, recolors in place and removes cleanly without touching domain reps/overpaint/masks', async () => {
    const f = makeAdapterFixture();
    const atoms = [
      { ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
      { ...atom('A:2:HOH:O', '2', 5, 0, 0), resn: 'HOH', isPolymer: false, isSolvent: true },
    ];
    addRecord(f.adapter, '1hsg', atoms);
    seedDomainRep(f);

    electrostaticGridStore.putAs('es-field-1', testGrid());
    electrostaticGridStore.pin('es-field-1');

    (f.adapter as any).surfaceColoring = esColoring();
    await (f.adapter as any).syncSurfaceColoring(projFor());

    const compCell = f.plugin.state.data.cells.get(COMP_REF);
    const repCell = f.plugin.state.data.cells.get(REP_REF);
    expect(compCell).toBeDefined();
    expect(repCell).toBeDefined();
    expect(compCell.transform.parent).toBe('ms/root/1hsg');
    expect(repCell.transform.parent).toBe(COMP_REF);

    const params = repCell.transform.params;
    expect(params.type.name).toBe('molecular-surface');
    expect(params.type.params.probeRadius).toBe(1.4);
    expect(params.type.params.alpha).toBeCloseTo(0.8, 6);
    expect(params.type.params.solidInterior).toBe(false);
    expect(params.type.params.smoothColors).toEqual({ name: 'off', params: {} });
    expect(params.type.params.clip).toEqual({ variant: 'pixel', objects: [] });
    expect(params.colorTheme.name).toBe(ELECTROSTATICS_THEME_NAME);
    expect(params.colorTheme.params.fieldKey).toBe('es-field-1');
    expect(params.colorTheme.params.paletteId).toBe('red-white-blue');
    expect(params.colorTheme.params.domain).toEqual([-5, 5]);
    expect(params.colorTheme.params.offset).toBeCloseTo(1.4, 6);

    // Domain rep colorTheme/overpaint untouched; masks/colors untouched; no atom overpaint added by coloring.
    expect(f.plugin.state.data.cells.get(DOMAIN_REP_REF).transform.params.colorTheme).toEqual({
      name: 'uniform',
      params: { value: 0xff0000 },
    });
    expect(f.plugin.state.data.cells.get(DOMAIN_OVERPAINT_REF).transform.params.layers).toHaveLength(1);
    expect(f.deleted).toEqual([]);

    // Palette/domain/opacity change updates the same rep in place (no delete/rebuild).
    (f.adapter as any).surfaceColoring = esColoring({
      paletteId: 'blue-white-red',
      domain: [-10, 10],
      opacity: 0.45,
    });
    await (f.adapter as any).syncSurfaceColoring(projFor());
    const recolored = f.plugin.state.data.cells.get(REP_REF).transform.params;
    expect(recolored.colorTheme.name).toBe(ELECTROSTATICS_THEME_NAME);
    expect(recolored.colorTheme.params.paletteId).toBe('blue-white-red');
    expect(recolored.colorTheme.params.domain).toEqual([-10, 10]);
    expect(recolored.type.params.alpha).toBeCloseTo(0.45, 6);
    expect(f.deleted).not.toContain(REP_REF);
    expect(f.deleted).not.toContain(COMP_REF);

    // Switching to none removes both dedicated cells.
    (f.adapter as any).surfaceColoring = { kind: 'none' };
    await (f.adapter as any).syncSurfaceColoring(projFor());
    expect(f.deleted).toContain(REP_REF);
    expect(f.deleted).toContain(COMP_REF);
    expect(f.plugin.state.data.cells.get(REP_REF)).toBeUndefined();
    expect(f.plugin.state.data.cells.get(COMP_REF)).toBeUndefined();
    expect(f.plugin.state.data.cells.get(DOMAIN_REP_REF)).toBeDefined();
  });

  it('selects KD vs MLP color themes and manages KD spatial index lifecycle', async () => {
    const f = makeAdapterFixture();
    const atoms = [
      { ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
      { ...atom('A:2:ARG:CA', '2', 4, 0, 0), resn: 'ARG', isPolymer: true, isSolvent: false },
      { ...atom('A:3:HOH:O', '3', 8, 0, 0), resn: 'HOH', isPolymer: false, isSolvent: true },
    ];
    addRecord(f.adapter, '1hsg', atoms);
    const keys = atoms.map((a) => a.key);

    const kdColoring = normalizeSurfaceColoring({
      kind: 'hydrophobicity',
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      domain: [-4.5, 4.5],
      objectIds: ['1hsg'],
      target: 'all',
      targetKeys: { '1hsg': keys },
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
    });
    (f.adapter as any).surfaceColoring = kdColoring;
    await (f.adapter as any).syncSurfaceColoring(projFor());

    let repParams = f.plugin.state.data.cells.get(REP_REF).transform.params;
    expect(repParams.colorTheme.name).toBe(HYDROPHOBICITY_KD_THEME_NAME);
    expect(repParams.colorTheme.params.objectId).toBe('1hsg');
    expect(repParams.colorTheme.params.scaleId).toBe(KYTE_DOOLITTLE_SCALE_ID);
    expect(getHydrophobicityKdIndexInfo('1hsg').count).toBe(2); // solvent HOH excluded

    const mlpKey = putMlpGrid(
      {
        origin: [-5, -5, -5],
        spacing: 5,
        dimensions: [2, 2, 2],
        values: new Float32Array(8).fill(3),
      },
      'mlp-field-1',
    );
    const mlpColoring = normalizeSurfaceColoring({
      kind: 'hydrophobicity',
      scaleId: 'mlp',
      fieldKey: mlpKey,
      paletteId: 'lipophilicity',
      domain: [-20, 20],
      objectIds: ['1hsg'],
      target: 'all',
      targetKeys: { '1hsg': keys },
      surfaceType: 'gaussian-surface',
      probeRadius: 1.6,
      opacity: 0.9,
    });
    (f.adapter as any).surfaceColoring = mlpColoring;
    await (f.adapter as any).syncSurfaceColoring(projFor());

    repParams = f.plugin.state.data.cells.get(REP_REF).transform.params;
    expect(repParams.colorTheme.name).toBe(HYDROPHOBICITY_MLP_THEME_NAME);
    expect(repParams.colorTheme.params.fieldKey).toBe(mlpKey);
    expect(repParams.type.name).toBe('gaussian-surface');
    expect(repParams.type.params.radiusOffset).toBeCloseTo(0.2, 6);
    expect(getHydrophobicityKdIndexInfo('1hsg').count).toBe(0);
  });

  it('drops stale ES coloring rep while a target MLP grid is still loading and mounts MLP after rehydration', async () => {
    const f = makeAdapterFixture();
    const atoms = [
      { ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
      { ...atom('A:2:ARG:CA', '2', 4, 0, 0), resn: 'ARG', isPolymer: true, isSolvent: false },
    ];
    addRecord(f.adapter, '1hsg', atoms);
    seedDomainRep(f);
    electrostaticGridStore.putAs('es-field-1', testGrid());
    electrostaticGridStore.pin('es-field-1');

    (f.adapter as any).surfaceColoring = esColoring();
    await (f.adapter as any).syncSurfaceColoring(projFor());
    expect(f.plugin.state.data.cells.get(REP_REF).transform.params.colorTheme.name).toBe(
      ELECTROSTATICS_THEME_NAME,
    );

    const mlpReload = vi
      .spyOn(f.adapter as any, 'requestMlpGridReload')
      .mockImplementation(() => {});
    try {
      (f.adapter as any).surfaceColoring = normalizeSurfaceColoring({
        kind: 'hydrophobicity',
        scaleId: 'mlp',
        fieldKey: 'mlp-field-pending',
        paletteId: 'lipophilicity',
        domain: [-20, 20],
        objectIds: ['1hsg'],
        target: 'all',
        targetKeys: { '1hsg': atoms.map((a) => a.key) },
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 0.9,
      });
      await (f.adapter as any).syncSurfaceColoring(projFor());

      expect(mlpReload).toHaveBeenCalledWith('mlp-field-pending');
      expect(f.deleted).toContain(REP_REF);
      expect(f.deleted).toContain(COMP_REF);
      expect(f.plugin.state.data.cells.get(REP_REF)).toBeUndefined();
      expect(f.plugin.state.data.cells.get(COMP_REF)).toBeUndefined();
      expect([...(f.adapter as any).coloringNodes.values()].some((n: any) => n.objectId === '1hsg')).toBe(false);

      // Domain surface, domain overpaint and domain masks are never touched.
      expect(f.deleted).not.toContain(DOMAIN_REP_REF);
      expect(f.deleted).not.toContain(DOMAIN_OVERPAINT_REF);
      expect(f.plugin.state.data.cells.get(DOMAIN_REP_REF).transform.params.colorTheme).toEqual({
        name: 'uniform',
        params: { value: 0xff0000 },
      });
      expect(f.plugin.state.data.cells.get(DOMAIN_OVERPAINT_REF).transform.params.layers).toHaveLength(1);

      // Once rehydration completes, normal projection sync attaches the MLP rep.
      putMlpGrid(
        {
          origin: [-5, -5, -5],
          spacing: 5,
          dimensions: [2, 2, 2],
          values: new Float32Array(8).fill(1.5),
        },
        'mlp-field-pending',
      );
      await (f.adapter as any).syncSurfaceColoring(projFor());
      const mlpRep = f.plugin.state.data.cells.get(REP_REF);
      expect(mlpRep).toBeDefined();
      expect(mlpRep.transform.params.colorTheme.name).toBe(HYDROPHOBICITY_MLP_THEME_NAME);
      expect(mlpRep.transform.params.colorTheme.params.fieldKey).toBe('mlp-field-pending');
      expect([...(f.adapter as any).coloringNodes.values()].find((n: any) => n.objectId === '1hsg')?.repRef).toBe(REP_REF);
    } finally {
      mlpReload.mockRestore();
    }
  });

  it('removes previous KD coloring rep for invalid MLP (no fieldKey) and pending ES grid, clearing KD index', async () => {
    const f = makeAdapterFixture();
    const atoms = [
      { ...atom('A:1:ILE:CA', '1', 0, 0, 0), resn: 'ILE', isPolymer: true, isSolvent: false },
      { ...atom('A:2:ARG:CA', '2', 4, 0, 0), resn: 'ARG', isPolymer: true, isSolvent: false },
    ];
    addRecord(f.adapter, '1hsg', atoms);
    seedDomainRep(f);
    const keys = atoms.map((a) => a.key);
    const kdColoring = () =>
      normalizeSurfaceColoring({
        kind: 'hydrophobicity',
        scaleId: KYTE_DOOLITTLE_SCALE_ID,
        paletteId: 'blue-red',
        domain: [-4.5, 4.5],
        objectIds: ['1hsg'],
        target: 'all',
        targetKeys: { '1hsg': keys },
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 1,
      });

    (f.adapter as any).surfaceColoring = kdColoring();
    await (f.adapter as any).syncSurfaceColoring(projFor());
    expect(f.plugin.state.data.cells.get(REP_REF)).toBeDefined();
    expect(getHydrophobicityKdIndexInfo('1hsg').count).toBe(2);

    // Invalid MLP state (no fieldKey yet): no reload is possible, stale KD rep must go.
    const mlpReload = vi
      .spyOn(f.adapter as any, 'requestMlpGridReload')
      .mockImplementation(() => {});
    const esReload = vi
      .spyOn(f.adapter as any, 'requestEsGridReload')
      .mockImplementation(() => {});
    try {
      const noKeyMlp = normalizeSurfaceColoring({
        kind: 'hydrophobicity',
        scaleId: 'mlp',
        paletteId: 'lipophilicity',
        domain: [-20, 20],
        objectIds: ['1hsg'],
        target: 'all',
        targetKeys: { '1hsg': keys },
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 1,
      });
      expect(hydrophobicitySurfaceLayers(noKeyMlp)).toHaveLength(1);
      (f.adapter as any).surfaceColoring = noKeyMlp;
      await (f.adapter as any).syncSurfaceColoring(projFor());

      expect(mlpReload).not.toHaveBeenCalled();
      expect(f.plugin.state.data.cells.get(REP_REF)).toBeUndefined();
      expect(f.plugin.state.data.cells.get(COMP_REF)).toBeUndefined();
      expect([...(f.adapter as any).coloringNodes.values()].some((n: any) => n.objectId === '1hsg')).toBe(false);
      expect(getHydrophobicityKdIndexInfo('1hsg').count).toBe(0);

      // Re-attach KD, then switch to an ES scene whose grid is not in memory yet:
      // old KD rep is removed while ES grid rehydration is pending.
      (f.adapter as any).surfaceColoring = kdColoring();
      await (f.adapter as any).syncSurfaceColoring(projFor());
      expect(f.plugin.state.data.cells.get(REP_REF)).toBeDefined();

      (f.adapter as any).surfaceColoring = esColoring({ fieldKey: 'es-grid-not-loaded' });
      await (f.adapter as any).syncSurfaceColoring(projFor());
      expect(esReload).toHaveBeenCalledWith('es-grid-not-loaded');
      expect(f.plugin.state.data.cells.get(REP_REF)).toBeUndefined();
      expect(f.plugin.state.data.cells.get(COMP_REF)).toBeUndefined();
      expect([...(f.adapter as any).coloringNodes.values()].some((n: any) => n.objectId === '1hsg')).toBe(false);
      expect(f.deleted).not.toContain(DOMAIN_REP_REF);
      expect(f.deleted).not.toContain(DOMAIN_OVERPAINT_REF);
      expect(f.plugin.state.data.cells.get(DOMAIN_REP_REF)).toBeDefined();
    } finally {
      mlpReload.mockRestore();
      esReload.mockRestore();
    }
  });

  it('projects independent near/far clip planes onto rep type.params.clip without touching camera radius or overpaint', async () => {
    const f = makeAdapterFixture();
    addRecord(f.adapter, '1hsg', [atom('A:1:GLY:CA', '1', 0, 0, 0)]);
    seedDomainRep(f);
    electrostaticGridStore.putAs('es-field-1', testGrid());
    (f.adapter as any).surfaceColoring = esColoring();
    await (f.adapter as any).syncSurfaceColoring(projFor());

    // Independent slab offsets (nearActive + farActive 6-key state).
    (f.adapter as any).clipping = normalizeClipping({
      enabled: true,
      mode: 'slab',
      near: 2,
      far: 30,
      nearActive: true,
      farActive: true,
    });
    (f.adapter as any).applyCameraProjection();

    expect(f.container.dataset.clipping).toBe('clip slab, 2, 30');
    for (const ref of [DOMAIN_REP_REF, REP_REF]) {
      const p = f.plugin.state.data.cells.get(ref).transform.params;
      expect(p.type.params.clip.variant).toBe('pixel');
      expect(p.type.params.clip.objects).toHaveLength(2);
      const [nearObj, farObj] = p.type.params.clip.objects;
      expect(nearObj.invert).toBe(true);
      expect(farObj.invert).toBe(false);
      expect(nearObj.position[0]).toBeCloseTo(0, 5);
      expect(nearObj.position[1]).toBeCloseTo(0, 5);
      expect(nearObj.position[2]).toBeCloseTo(2, 5);
      expect(farObj.position[2]).toBeCloseTo(-30, 5);
      const n = rotatePlaneNormal(nearObj.rotation);
      expect(n[0]).toBeCloseTo(0, 5);
      expect(n[1]).toBeCloseTo(0, 5);
      expect(n[2]).toBeCloseTo(-1, 5);
      // Overpaint untouched on domain rep.
      expect(p.overpaint).toBeUndefined();
    }
    expect(
      f.plugin.state.data.cells.get(DOMAIN_OVERPAINT_REF).transform.params.layers,
    ).toHaveLength(1);
    expect(f.camera.setCalls.some((c) =>
      ['radius', 'radiusMax', 'minNear', 'minFar', 'clipFar'].some((k) => k in c.snapshot),
    )).toBe(false);

    // Moving the camera shifts planes in camera-target space.
    f.camera.setState({ position: [0, 0, 25], target: [0, 0, 5] }, 0);
    (f.adapter as any).syncClippingPlanes();
    let clip = f.plugin.state.data.cells.get(REP_REF).transform.params.type.params.clip;
    expect(clip.objects[0].position[2]).toBeCloseTo(7, 5); // 5 + 2
    expect(clip.objects[1].position[2]).toBeCloseTo(5 - 30, 5);

    // Only near active.
    (f.adapter as any).clipping = normalizeClipping({
      enabled: true,
      mode: 'near',
      near: 3,
      far: 30,
      nearActive: true,
      farActive: false,
    });
    (f.adapter as any).applyCameraProjection();
    expect(f.container.dataset.clipping).toBe('clip near, 3');
    clip = f.plugin.state.data.cells.get(REP_REF).transform.params.type.params.clip;
    expect(clip.objects).toHaveLength(1);
    expect(clip.objects[0].invert).toBe(true);

    // Legacy 4-key near clipping still maps to active planes.
    (f.adapter as any).clipping = normalizeClipping({
      enabled: true,
      mode: 'far',
      near: 3,
      far: 12,
    });
    (f.adapter as any).syncClippingPlanes();
    clip = f.plugin.state.data.cells.get(REP_REF).transform.params.type.params.clip;
    expect(clip.objects).toHaveLength(1);
    expect(clip.objects[0].invert).toBe(false);

    // Off clears objects on every rep and never rewrites camera clipFar/radius.
    (f.adapter as any).clipping = normalizeClipping({ enabled: false, mode: 'slab', near: 3, far: 12 });
    (f.adapter as any).applyCameraProjection();
    expect(f.container.dataset.clipping).toBe('clip off');
    for (const ref of [DOMAIN_REP_REF, REP_REF]) {
      expect(f.plugin.state.data.cells.get(ref).transform.params.type.params.clip).toEqual({
        variant: 'pixel',
        objects: [],
      });
    }
    expect(f.camera.setCalls.some((c) =>
      ['radius', 'radiusMax', 'minNear', 'minFar', 'clipFar'].some((k) => k in c.snapshot),
    )).toBe(false);
  });
});
