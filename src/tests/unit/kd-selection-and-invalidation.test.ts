import { afterEach, describe, expect, it } from 'vitest';

import { KYTE_DOOLITTLE_SCALE_ID, hydrophobicityValueForResidue } from '@/domain/hydrophobicityScales';
import { hydroLayerIdForObject, hydrophobicitySurfaceLayers, normalizeSurfaceColoring } from '@/domain/surfaceColoring';
import type { AtomRecord } from '@/domain/atoms';
import {
  clearHydrophobicityKdAtoms,
  ensureHydrophobicityKdAtoms,
  getHydrophobicityKdIndexInfo,
  hydrophobicityKdColorThemeProvider,
  sampleKdValue,
} from '@/graphics/surfaceProperties/hydrophobicity/colorThemes';
import { StudioSession } from '@/stores/session';
import type { DomainState } from '@/domain/state';
import { addRecord, makeAdapterFixture } from './adapter-harness';

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

const REP_REF = 'ms/proj/1hsg/surface-coloring/legacy-surface/rep';
const DOMAIN_REP_REF = 'ms/proj/1hsg/rep/surface';

function makeAtom(
  key: string,
  chain: string,
  resi: string,
  resn: string,
  name: string,
  x: number,
  y: number,
  z: number,
): AtomRecord {
  return {
    key,
    chain,
    resi,
    resn,
    name,
    x,
    y,
    z,
    elem: 'C',
    isPolymer: true,
    isSolvent: false,
    isHydrogen: false,
  } as AtomRecord;
}

function projFor(id = '1hsg'): any {
  return {
    objects: [{ objectId: id, visible: true }],
    overlays: [],
    measurements: [],
    background: '#ffffff',
    lighting: 'classic',
    clipping: { enabled: false, mode: 'slab', near: 10, far: 30 },
    cameraMode: 'perspective',
    stickRadius: 0.2,
  };
}

function seedDomainRep(f: ReturnType<typeof makeAdapterFixture>, id = '1hsg'): void {
  f.plugin.state.data.cells.set(DOMAIN_REP_REF, {
    transform: {
      ref: DOMAIN_REP_REF,
      params: {
        type: { name: 'molecular-surface', params: { alpha: 1, probeRadius: 1.4 } },
        colorTheme: { name: 'uniform', params: { value: 0x123456 } },
      },
    },
  });
  (f.adapter as any).objectNodes.set(id, {
    visible: true,
    kinds: {
      surface: {
        refs: [DOMAIN_REP_REF],
        signature: 'sig',
        colorSignature: 'csig',
        overpaintRef: null,
      },
    },
  });
}

afterEach(() => {
  clearHydrophobicityKdAtoms();
});

describe('P0-4 KD selection filters atoms before building spatial index', () => {
  it('ignores adjacent chain B atoms closer to the surface vertex than chain A when only chain A is selected', async () => {
    const f = makeAdapterFixture();
    // Chain A: ILE (KD = +4.5); chain B: ARG (KD = -4.5, opposite sign).
    // Each chain has 3 heavy polymer atoms so both chains are valid polymer targets.
    const aAtoms = [
      makeAtom('A:1:ILE:CA', 'A', '1', 'ILE', 'CA', 0, 0, 0),
      makeAtom('A:1:ILE:CB', 'A', '1', 'ILE', 'CB', 0, 1.5, 0),
      makeAtom('A:1:ILE:C', 'A', '1', 'ILE', 'C', -1.5, 0, 0),
    ];
    const bAtoms = [
      makeAtom('B:1:ARG:CA', 'B', '1', 'ARG', 'CA', 1.5, 0, 0),
      makeAtom('B:1:ARG:CB', 'B', '1', 'ARG', 'CB', 1.5, 1.5, 0),
      makeAtom('B:1:ARG:C', 'B', '1', 'ARG', 'C', 2.5, -1, 0),
    ];
    const allAtoms = [...aAtoms, ...bAtoms];
    addRecord(f.adapter, '1hsg', allAtoms);
    seedDomainRep(f);

    // A surface vertex on A that is strictly closer to B's CA (0.7 A) than to A's CA (0.8 A).
    const vertex: [number, number, number] = [0.8, 0, 0];
    const distB = Math.hypot(vertex[0] - 1.5, vertex[1], vertex[2]);
    const distA = Math.hypot(vertex[0], vertex[1], vertex[2]);
    expect(distB).toBeLessThan(distA);

    // Unfiltered ('all') index picks B's ARG (-4.5) at that vertex — proving the setup discriminates.
    ensureHydrophobicityKdAtoms('unfiltered', allAtoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'all',
      revision: 1,
    });
    expect(sampleKdValue('unfiltered', ...vertex)).toBe(hydrophobicityValueForResidue('ARG', KYTE_DOOLITTLE_SCALE_ID));
    expect(sampleKdValue('unfiltered', ...vertex)).toBeCloseTo(-4.5, 6);

    // Adapter selection-mode projection for chain A only.
    const aKeys = aAtoms.map((a) => a.key);
    (f.adapter as any).surfaceColoring = normalizeSurfaceColoring({
      kind: 'hydrophobicity',
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      domain: [-4.5, 4.5],
      objectIds: ['1hsg'],
      target: 'selection',
      targetKeys: { '1hsg': aKeys },
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
    });
    await (f.adapter as any).syncSurfaceColoring(projFor('1hsg'));

    // Index only contains chain A's 3 heavy polymer atoms (B excluded before indexing).
    expect(getHydrophobicityKdIndexInfo('1hsg').count).toBe(aAtoms.length);
    const withSelection = sampleKdValue('1hsg', ...vertex);
    expect(withSelection).toBeCloseTo(hydrophobicityValueForResidue('ILE', KYTE_DOOLITTLE_SCALE_ID), 6);
    expect(withSelection).toBeCloseTo(4.5, 6);

    // Real vertex theme factory also produces A's hydrophobicity color at that vertex (not B's).
    const repParams = f.plugin.state.data.cells.get(REP_REF).transform.params;
    expect(repParams.colorTheme.params.objectId).toBe('1hsg');
    const theme = hydrophobicityKdColorThemeProvider.factory({} as any, repParams.colorTheme.params);
    const colorAtVertex = theme.color({ kind: 'position-location', position: [...vertex] } as any, false);
    const colorAtIleSite = theme.color({ kind: 'position-location', position: [0, 0, 0] } as any, false);
    expect(colorAtVertex).toBe(colorAtIleSite);

    // Removing chain B entirely from record.atoms gives identical sampled values point-by-point.
    addRecord(f.adapter, '1hsg', aAtoms.map((a) => ({ ...a })));
    await (f.adapter as any).syncSurfaceColoring(projFor('1hsg'));
    const probes: Array<[number, number, number]> = [
      vertex,
      [0, 0, 0],
      [0.2, 0.3, 0],
      [0.5, -0.4, 0.3],
      [-0.6, 0.4, 0.2],
    ];
    ensureHydrophobicityKdAtoms('only-a-baseline', aAtoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'all',
      revision: 1,
    });
    for (const p of probes) {
      const expected = sampleKdValue('only-a-baseline', ...p);
      expect(sampleKdValue('1hsg', ...p)).toBe(expected);
    }

    // Switching selection to chain B records new selection identity and re-indexes to B's atoms.
    const beforeVersion = getHydrophobicityKdIndexInfo('1hsg').version;
    (f.adapter as any).surfaceColoring = normalizeSurfaceColoring({
      kind: 'hydrophobicity',
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      domain: [-4.5, 4.5],
      objectIds: ['1hsg'],
      target: 'selection',
      targetKeys: { '1hsg': bAtoms.map((a) => a.key) },
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
    });
    addRecord(f.adapter, '1hsg', allAtoms.map((a) => ({ ...a })));
    await (f.adapter as any).syncSurfaceColoring(projFor('1hsg'));
    expect(getHydrophobicityKdIndexInfo('1hsg').count).toBe(bAtoms.length);
    expect(getHydrophobicityKdIndexInfo('1hsg').version).toBeGreaterThan(beforeVersion);
    expect(sampleKdValue('1hsg', 1.5, 0, 0)).toBeCloseTo(-4.5, 6);
  });

  it('session selection mode end-to-end produces values identical to removing B before computing', async () => {
    const pdb = [
      'ATOM      1  CA  ILE A   1       0.000   0.000   0.000  1.00 20.00           C',
      'ATOM      2  CB  ILE A   1       0.000   1.500   0.000  1.00 20.00           C',
      'ATOM      3  CA  ARG B   1       1.500   0.000   0.000  1.00 20.00           C',
      'ATOM      4  CB  ARG B   1       1.500   1.500   0.000  1.00 20.00           C',
      'END',
    ].join('\n');
    const s = new StudioSession();
    await s.openPdbText(pdb, 'ab');
    const id = domainOf(s).objects[0]!.id;
    await s.executeCommand('select chain A');

    await s.setHydrophobicitySurface({ scaleId: KYTE_DOOLITTLE_SCALE_ID, target: 'selection' });
    const coloring = domainOf(s).surfaceColoring;
    expect(coloring.kind).toBe('layers');
    const layer = hydrophobicitySurfaceLayers(coloring)[0];
    if (!layer) throw new Error('expected hydrophobicity');
    expect(layer.objectIds).toEqual([id]);

    const f = makeAdapterFixture();
    const recAtoms = (domainOf(s).objects[0]!.atoms as AtomRecord[]).map((a) => ({ ...a }));
    addRecord(f.adapter, id, recAtoms);
    (f.adapter as any).surfaceColoring = coloring;
    await (f.adapter as any).syncSurfaceColoring(projFor(id));

    const probe: [number, number, number] = [0.8, 0, 0];
    const selectionSample = sampleKdValue(id, ...probe);
    const selectionCount = getHydrophobicityKdIndexInfo(id).count;
    expect(selectionCount).toBe(recAtoms.filter((a) => a.chain === 'A' && a.isPolymer !== false).length);

    // Remove B atoms physically from adapter record and re-run with selection of all remaining atoms.
    const aOnly = recAtoms.filter((a) => a.chain === 'A');
    addRecord(f.adapter, id, aOnly);
    (f.adapter as any).surfaceColoring = normalizeSurfaceColoring({
      kind: 'hydrophobicity',
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      domain: [-4.5, 4.5],
      objectIds: [id],
      target: 'all',
      targetKeys: { [id]: aOnly.map((a) => a.key) },
      surfaceType: 'molecular-surface',
      probeRadius: 1.4,
      opacity: 1,
    });
    await (f.adapter as any).syncSurfaceColoring(projFor(id));

    expect(getHydrophobicityKdIndexInfo(id).count).toBe(aOnly.length);
    expect(sampleKdValue(id, ...probe)).toBe(selectionSample);
    expect(selectionSample).toBeCloseTo(4.5, 6);
  });
});

describe('P1-5 KD spatial index signature covers residue identity, selection and revision, not palette/range', () => {
  it('rebuilds when only residue names change with same object ID, coordinates and atom count', () => {
    const atoms = [
      makeAtom('A:1:LEU:CA', 'A', '1', 'LEU', 'CA', 0, 0, 0),
      makeAtom('A:1:LEU:CB', 'A', '1', 'LEU', 'CB', 1, 0, 0),
    ];
    const first = ensureHydrophobicityKdAtoms('kd-resn', atoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'all',
      revision: 3,
    });
    expect(first.rebuilt).toBe(true);
    expect(sampleKdValue('kd-resn', 0, 0, 0)).toBeCloseTo(3.8, 6);

    // Identical inputs -> cache hit, no rebuild.
    const cached = ensureHydrophobicityKdAtoms('kd-resn', atoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'all',
      revision: 3,
    });
    expect(cached).toEqual({ version: first.version, rebuilt: false });

    // Mutate ONLY residue names in place (same keys, same coords, same length, same revision option).
    atoms[0]!.resn = 'ARG';
    atoms[1]!.resn = 'ARG';
    const renamed = ensureHydrophobicityKdAtoms('kd-resn', atoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'all',
      revision: 3,
    });
    expect(renamed.rebuilt).toBe(true);
    expect(renamed.version).toBeGreaterThan(first.version);
    expect(sampleKdValue('kd-resn', 0, 0, 0)).toBeCloseTo(-4.5, 6);

    // Changing only selection identity also invalidates.
    const selChanged = ensureHydrophobicityKdAtoms('kd-resn', atoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'selection:other',
      revision: 3,
    });
    expect(selChanged.rebuilt).toBe(true);
    expect(selChanged.version).toBeGreaterThan(renamed.version);

    // Changing structure revision also invalidates.
    const revChanged = ensureHydrophobicityKdAtoms('kd-resn', atoms, KYTE_DOOLITTLE_SCALE_ID, {
      selectionKey: 'selection:other',
      revision: 4,
    });
    expect(revChanged.rebuilt).toBe(true);
    expect(revChanged.version).toBeGreaterThan(selChanged.version);
  });

  it('adapter recolor of palette and range updates rep theme without rebuilding the KD spatial index', async () => {
    const s = new StudioSession();
    const pdb = [
      'ATOM      1  CA  ILE A   1       0.000   0.000   0.000  1.00 20.00           C',
      'ATOM      2  CB  ILE A   1       1.500   0.000   0.000  1.00 20.00           C',
      'ATOM      3  CA  ARG A   2       4.000   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n');
    await s.openPdbText(pdb, 'kdcol');
    const id = domainOf(s).objects[0]!.id;

    const f = makeAdapterFixture();
    addRecord(f.adapter, id, domainOf(s).objects[0]!.atoms.map((a) => ({ ...a })));

    await s.setHydrophobicitySurface({ scaleId: KYTE_DOOLITTLE_SCALE_ID, paletteId: 'blue-red', range: [-4.5, 4.5] });
    (f.adapter as any).surfaceColoring = domainOf(s).surfaceColoring;
    await (f.adapter as any).syncSurfaceColoring(projFor(id));

    const info1 = getHydrophobicityKdIndexInfo(id);
    expect(info1.count).toBe(3);
    const rep1 = f.plugin.state.data.cells.get(`ms/proj/${id}/surface-coloring/${encodeURIComponent(hydroLayerIdForObject(KYTE_DOOLITTLE_SCALE_ID, id))}/rep`)!.transform.params;
    expect(rep1.colorTheme.params.paletteId).toBe('blue-red');

    await s.recolorHydrophobicitySurface({ paletteId: 'gold-teal', range: [-2.5, 2.5] });
    (f.adapter as any).surfaceColoring = domainOf(s).surfaceColoring;
    await (f.adapter as any).syncSurfaceColoring(projFor(id));

    const rep2 = f.plugin.state.data.cells.get(`ms/proj/${id}/surface-coloring/${encodeURIComponent(hydroLayerIdForObject(KYTE_DOOLITTLE_SCALE_ID, id))}/rep`)!.transform.params;
    expect(rep2.colorTheme.params.paletteId).toBe('gold-teal');
    expect(rep2.colorTheme.params.domain).toEqual([-2.5, 2.5]);
    expect(getHydrophobicityKdIndexInfo(id)).toEqual(info1); // version AND count unchanged

    // Renaming residues on the adapter record (same keys, coords, length, object id) rebuilds index and changes values.
    const mutated = domainOf(s).objects[0]!.atoms.map((a) => ({ ...a, resn: 'ARG' }));
    addRecord(f.adapter, id, mutated);
    (f.adapter as any).surfaceColoring = domainOf(s).surfaceColoring;
    await (f.adapter as any).syncSurfaceColoring(projFor(id));
    expect(getHydrophobicityKdIndexInfo(id).version).toBeGreaterThan(info1.version);
    expect(sampleKdValue(id, 0, 0, 0)).toBeCloseTo(-4.5, 6);
  });
});
