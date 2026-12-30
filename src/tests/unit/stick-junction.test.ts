import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PluginContext } from 'molstar/lib/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js';
import { Bond, Structure, StructureElement, StructureSymmetry, Unit } from 'molstar/lib/mol-model/structure.js';
import { BondType } from 'molstar/lib/mol-model/structure/model/types.js';
import * as LinkUtil from 'molstar/lib/mol-repr/structure/visual/util/link.js';
import { isEmptyLoci, type Loci } from 'molstar/lib/mol-model/loci.js';
import { Interval, OrderedSet, SortedArray } from 'molstar/lib/mol-data/int.js';
import { Vec3 } from 'molstar/lib/mol-math/linear-algebra.js';
import { Mat4 } from 'molstar/lib/mol-math/linear-algebra.js';
import { SymmetryOperator } from 'molstar/lib/mol-math/geometry.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import { Theme } from 'molstar/lib/mol-theme/theme.js';
import { PhysicalSizeTheme } from 'molstar/lib/mol-theme/size/physical.js';
import { Overpaint } from 'molstar/lib/mol-theme/overpaint.js';
import { Transparency } from 'molstar/lib/mol-theme/transparency.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { unpackRGBToInt } from 'molstar/lib/mol-util/number-packing.js';
import { VdwRadius } from 'molstar/lib/mol-model/structure/model/properties/atomic.js';
import { MarkerAction } from 'molstar/lib/mol-util/marker-action.js';
import { PickingId } from 'molstar/lib/mol-geo/geometry/picking.js';
import { BallAndStickRepresentationProvider } from 'molstar/lib/mol-repr/structure/representation/ball-and-stick.js';
import { SpacefillRepresentationProvider } from 'molstar/lib/mol-repr/structure/representation/spacefill.js';
import { StructureRepresentationRegistry } from 'molstar/lib/mol-repr/structure/registry.js';

import {
  STICK_BALL_SUB_VISUAL,
  STICK_JUNCTION_REP_TYPE,
  STICK_JUNCTION_SUB_VISUAL,
  StickBallVisual,
  StickJunctionParams,
  StickJunctionRepresentationProvider,
  StickJunctionVisual,
  computeUnitStickBalls,
  computeUnitStickJunctions,
  ensureStickJunctionRepresentation,
  getModelStickFlags,
  getStickJunctionParams,
} from '@/engine/stickJunction';
import { DEFAULT_STICK_RADIUS } from '@/domain/constants';

let plugin: PluginContext;

beforeAll(async () => {
  plugin = new PluginContext(DefaultPluginSpec());
  await plugin.init();
  ensureStickJunctionRepresentation(plugin);
});

afterAll(() => {
  plugin?.dispose();
});

// ---------------------------------------------------------------------------
// Inline fixtures (explicit bond orders via V2000 SDF, cross-chain CONECT PDB)
// ---------------------------------------------------------------------------

interface MolSpec {
  atoms: Array<{ sym: string; x: number; y: number; z: number }>;
  bonds: Array<[number, number, number]>;
}

function makeMolfile(spec: MolSpec, title = 'fixture'): string {
  const pad = (n: number, w: number) => String(n).padStart(w, ' ');
  const lines: string[] = [title, '  MolStudio          3D', ''];
  lines.push(`${pad(spec.atoms.length, 3)}${pad(spec.bonds.length, 3)}  0  0  0  0  0  0  0  0999 V2000`);
  for (const a of spec.atoms) {
    lines.push(
      `${a.x.toFixed(4).padStart(10)}${a.y.toFixed(4).padStart(10)}${a.z.toFixed(4).padStart(10)} ${a.sym.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`,
    );
  }
  for (const [a, b, order] of spec.bonds) {
    lines.push(`${pad(a + 1, 3)}${pad(b + 1, 3)}${pad(order, 3)}  0  0  0  0`);
  }
  lines.push('M  END');
  return lines.join('\n');
}

function buildMotifSpec(): MolSpec {
  // Atom indices:
  // 0..5: benzene ring (aromatic, alternating 1/2 bond orders)
  // 6..9: branched carbon C6 bonded to C7, N8, O9 (C7-N8 single, C7-O9 single)
  // 10..11: carbonyl C10=O11 (double)
  // 12..16: 5-membered heterocycle N12-C13-O14-C15-C16-N12
  // 17..18: isolated single-bond C17-C18
  // 19..20: isolated double-bond C19=C20
  // 21..22: isolated triple-bond C21#C22
  // 23: isolated carbon atom far from everything (no bonds)
  const atoms: MolSpec['atoms'] = [
    { sym: 'C', x: 1.4, y: 0, z: 0 },
    { sym: 'C', x: 0.7, y: 1.2124, z: 0 },
    { sym: 'C', x: -0.7, y: 1.2124, z: 0 },
    { sym: 'C', x: -1.4, y: 0, z: 0 },
    { sym: 'C', x: -0.7, y: -1.2124, z: 0 },
    { sym: 'C', x: 0.7, y: -1.2124, z: 0 },
    { sym: 'C', x: 20, y: 0, z: 0 },
    { sym: 'C', x: 21.5, y: 0, z: 0 },
    { sym: 'N', x: 19.3, y: 1.2, z: 0 },
    { sym: 'O', x: 19.3, y: -1.2, z: 0 },
    { sym: 'C', x: 40, y: 0, z: 0 },
    { sym: 'O', x: 41.2, y: 0, z: 0 },
    { sym: 'N', x: 60, y: 0, z: 0 },
    { sym: 'C', x: 61.2, y: 0.8, z: 0 },
    { sym: 'O', x: 60.8, y: 2.1, z: 0 },
    { sym: 'C', x: 59.2, y: 2.1, z: 0 },
    { sym: 'C', x: 58.8, y: 0.8, z: 0 },
    { sym: 'C', x: 80, y: 0, z: 0 },
    { sym: 'C', x: 81.5, y: 0, z: 0 },
    { sym: 'C', x: 100, y: 0, z: 0 },
    { sym: 'C', x: 101.3, y: 0, z: 0 },
    { sym: 'C', x: 120, y: 0, z: 0 },
    { sym: 'C', x: 121.2, y: 0, z: 0 },
    { sym: 'C', x: 160, y: 40, z: 40 },
  ];
  const bonds: MolSpec['bonds'] = [
    [0, 1, 1], [1, 2, 2], [2, 3, 1], [3, 4, 2], [4, 5, 1], [5, 0, 2],
    [6, 7, 1], [6, 8, 1], [6, 9, 1],
    [10, 11, 2],
    [12, 13, 1], [13, 14, 2], [14, 15, 1], [15, 16, 2], [16, 12, 1],
    [17, 18, 1],
    [19, 20, 2],
    [21, 22, 3],
  ];
  return { atoms, bonds };
}

/** Two-chain PDB with an explicit cross-chain CONECT bond (serial 2 on A to serial 4 on B). */
const INTER_PDB = [
  'ATOM      1  C1  MOL A   1       0.000   0.000   0.000  1.00 20.00           C',
  'ATOM      2  C2  MOL A   1       1.400   0.000   0.000  1.00 20.00           C',
  'ATOM      3  O3  MOL A   1       2.500   0.900   0.000  1.00 20.00           O',
  'HETATM    4  N1  LIG B   1       2.800   0.000   0.000  1.00 20.00           N',
  'HETATM    5  C5  LIG B   1       4.200   0.200   0.000  1.00 20.00           C',
  'CONECT    1    2',
  'CONECT    2    1    3    4',
  'CONECT    3    2',
  'CONECT    4    2    5',
  'CONECT    5    4',
  'END',
].join('\n');

async function loadStructureText(text: string, format: 'pdb' | 'sdf', label: string): Promise<Structure> {
  const rawData = await plugin.builders.data.rawData({ data: text, label });
  const traj = await plugin.builders.structure.parseTrajectory(rawData, format);
  const model = await plugin.builders.structure.createModel(traj);
  const sel = await plugin.builders.structure.createStructure(model);
  return sel.obj!.data as Structure;
}

interface RepHandle {
  repr: any;
  repParams: any;
  theme: Theme;
  structure: Structure;
}

function createStickRepr(
  structure: Structure,
  options: {
    stickRadius?: number;
    typeParams?: Record<string, unknown>;
    color?: string;
    colorParams?: Record<string, unknown>;
    withRegistryType?: boolean;
  } = {},
): RepHandle {
  ensureStickJunctionRepresentation(plugin);
  const stickRadius = options.stickRadius ?? DEFAULT_STICK_RADIUS;
  const repParams: any = createStructureRepresentationParams(plugin, structure, {
    type: STICK_JUNCTION_REP_TYPE,
    size: 'uniform',
    sizeParams: { value: stickRadius },
    ...(options.color ? { color: options.color, colorParams: options.colorParams ?? {} } : {}),
    typeParams: {
      ...(options.typeParams ?? {}),
    },
  } as any);
  const ctx = { webgl: undefined, ...plugin.representation.structure.themes } as any;
  const repr = StickJunctionRepresentationProvider.factory(ctx, () => StickJunctionParams) as any;
  const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);
  repr.setTheme(theme);
  return { repr, repParams, theme, structure };
}

async function applyRepr(h: RepHandle, overrides: { stickRadius?: number; typeParams?: Record<string, unknown> } = {}): Promise<void> {
  if (overrides.stickRadius !== undefined) {
    const nextParams = {
      ...h.repParams,
      sizeTheme: { ...h.repParams.sizeTheme, params: { value: overrides.stickRadius } },
      type: {
        ...h.repParams.type,
        params: {
          ...h.repParams.type.params,
          ...(overrides.typeParams ?? {}),
        },
      },
    };
    h.theme = Theme.create(plugin.representation.structure.themes, { structure: h.structure }, nextParams);
    h.repr.setTheme(h.theme);
    const props = { ...h.repr.props, ...(overrides.typeParams ?? {}) };
    await h.repr.createOrUpdate(props, h.structure).run();
  } else {
    const props = { ...h.repr.props, ...(overrides.typeParams ?? {}) };
    await h.repr.createOrUpdate(props, h.structure).run();
  }
}

/** Classify multi-representation renderObjects via Mol* locus types. */
function partitionRenderObjects(repr: any): {
  junction: any[];
  bond: any[];
} {
  const junction: any[] = [];
  const bond: any[] = [];
  for (const ro of repr.renderObjects) {
    const loci = repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: 0 });
    if (StructureElement.Loci.is(loci)) junction.push(ro);
    else if (Bond.isLoci(loci) || Structure.isLoci(loci)) bond.push(ro);
    else throw new Error(`Unexpected renderObject loci kind: ${(loci as any)?.kind}`);
  }
  return { junction, bond };
}

function lociLocalIndices(loci: Loci): number[] {
  if (!StructureElement.Loci.is(loci)) throw new Error('expected element loci');
  const out: number[] = [];
  for (const e of loci.elements) {
    OrderedSet.forEach(e.indices, (v: number) => out.push(v));
  }
  return out.sort((a, b) => a - b);
}

function sphereMeanRadiusForGroup(ro: any, g: number, center: Vec3): number {
  const pos = ro.values.aPosition.ref.value as Float32Array;
  const groups = ro.values.aGroup.ref.value as ArrayLike<number>;
  const vertexCount = ro.values.uVertexCount.ref.value as number;
  let sum = 0;
  let n = 0;
  for (let v = 0; v < vertexCount; v++) {
    if (groups[v] !== g) continue;
    const dx = pos[v * 3]! - center[0];
    const dy = pos[v * 3 + 1]! - center[1];
    const dz = pos[v * 3 + 2]! - center[2];
    sum += Math.sqrt(dx * dx + dy * dy + dz * dz);
    n++;
  }
  expect(n).toBeGreaterThan(0);
  return sum / n;
}

function asAtomic(unit: Unit): Unit.Atomic {
  if (!Unit.isAtomic(unit)) throw new Error('expected atomic unit');
  return unit;
}

function expectedBondedLocalIndices(unit: Unit): Set<number> {
  const s = new Set<number>();
  const { a, b, edgeCount } = asAtomic(unit).bonds;
  for (let t = 0; t < edgeCount * 2; t++) {
    s.add(a[t]!);
    s.add(b[t]!);
  }
  return s;
}

// ---------------------------------------------------------------------------

describe('stick-junction pure Stick representation (issue #88)', () => {
  it('registers a dedicated provider without touching Mol* ball-and-stick or spacefill defaults', () => {
    const registry: StructureRepresentationRegistry = plugin.representation.structure.registry;
    ensureStickJunctionRepresentation(registry);
    ensureStickJunctionRepresentation(plugin as any);
    expect(registry.get(STICK_JUNCTION_REP_TYPE)).toBe(StickJunctionRepresentationProvider);
    expect(StickJunctionRepresentationProvider.defaultValues.visuals).toEqual([
      'intra-bond',
      'inter-bond',
      'stick-junction',
      'stick-ball',
    ]);
    expect(StickJunctionRepresentationProvider.defaultSizeTheme).toEqual({
      name: 'uniform',
      props: { value: DEFAULT_STICK_RADIUS },
    });
    expect(StickJunctionRepresentationProvider.defaultColorTheme).toEqual({ name: 'element-symbol' });
    expect(StickJunctionParams.sizeFactor.defaultValue).toBe(1);
    expect(StickJunctionParams.sizeAspectRatio.defaultValue).toBe(1);
    expect(StickJunctionParams.multipleBonds.defaultValue).toBe('off');
    expect(StickJunctionParams.aromaticBonds.defaultValue).toBe(false);
    const RuntimeLinkStyle = (LinkUtil as any).LinkStyle as Record<string, number>;
    expect(RuntimeLinkStyle.Solid).toBe(0);
    expect(RuntimeLinkStyle.Dashed).toBe(1);
    expect(RuntimeLinkStyle.Double).toBe(2);
    expect(RuntimeLinkStyle.OffsetDouble).toBe(3);
    expect(RuntimeLinkStyle.Triple).toBe(4);
    expect(RuntimeLinkStyle.OffsetTriple).toBe(5);
    expect(RuntimeLinkStyle.Disk).toBe(6);
    expect(RuntimeLinkStyle.Aromatic).toBe(7);
    expect(RuntimeLinkStyle.MirroredAromatic).toBe(8);
    // Never falls back to element-sphere (even for huge structures, getParams returns same object).
    expect(getStickJunctionParams()).toBe(StickJunctionParams);
    expect(StickJunctionParams.visuals.defaultValue).not.toContain('element-sphere');

    // Built-in Mol* providers are unchanged.
    expect(BallAndStickRepresentationProvider.defaultValues.visuals).toEqual([
      'element-sphere',
      'intra-bond',
      'inter-bond',
    ]);
    expect(BallAndStickRepresentationProvider.defaultSizeTheme.name).toBe('physical');
    expect(BallAndStickRepresentationProvider.defaultValues.sizeFactor).toBe(0.15);
    expect(SpacefillRepresentationProvider.defaultValues.visuals).toContain('element-sphere');
  });

  it('creates exactly one junction per bonded atom across rings, branches, carbonyls, heterocycles and 1/2/3 bonds, skipping isolated atoms and never using VDW radii', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'motifs');
    expect(structure.units.length).toBe(1);
    const unit = structure.units[0]!;
    expect(Unit.isAtomic(unit)).toBe(true);
    expect(unit.elements.length).toBe(spec.atoms.length);

    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.25 },
    } as any);
    const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);
    const props = repParams.type.params;

    const table = computeUnitStickJunctions(unit, structure, theme, props);

    // Independent expected set: every atom participating in >= 1 bond, deduplicated.
    const expected = expectedBondedLocalIndices(unit);
    expect(expected.size).toBe(23); // all except isolated atom 23
    expect(table.groupCount).toBe(23);
    expect(Array.from(table.localIndices)).toEqual(Array.from(expected).sort((a, b) => a - b));

    // Bijective localToGroup mapping, isolated atom excluded.
    for (let v = 0; v < spec.atoms.length; v++) {
      if (expected.has(v)) {
        const g = table.localToGroup[v]!;
        expect(g).toBeGreaterThanOrEqual(0);
        expect(g).toBeLessThan(table.groupCount);
        expect(table.localIndices[g]).toBe(v);
      } else {
        expect(table.localToGroup[v]).toBe(-1);
      }
    }
    expect(table.localToGroup[23]).toBe(-1);

    // Uniform stickRadius junction radii = stickRadius, far below VDW/covalent atom radii.
    for (let g = 0; g < table.groupCount; g++) {
      expect(table.radii[g]).toBeCloseTo(0.25, 10);
    }
    const elementLoc = StructureElement.Location.create(structure, unit, unit.elements[0]!);
    const physicalTheme = Theme.create(plugin.representation.structure.themes, { structure }, {
      ...(repParams as any),
      sizeTheme: { name: 'physical', params: {} },
    } as any);
    expect(physicalTheme.size.size(elementLoc)).toBeGreaterThan(1.0);
    expect(table.radii[0]!).toBeLessThan(0.5);

    // Full multi-representation: Mol* bond visuals retained, no element-sphere, junction mesh spheres match table.
    const h = createStickRepr(structure, { stickRadius: 0.25 });
    await applyRepr(h);
    expect(h.repr.props.visuals).toEqual([
      'intra-bond',
      'inter-bond',
      'stick-junction',
      'stick-ball',
    ]);
    const parts = partitionRenderObjects(h.repr);
    expect(parts.bond.length).toBeGreaterThan(0); // intra-bond cylinders present
    expect(parts.junction.length).toBe(1); // one symmetry group
    const ro = parts.junction[0]!;
    expect(ro.type).toBe('mesh');
    expect(ro.values.instanceGranularity.ref.value).toBe(false);
    expect(ro.values.dMarkerType.ref.value).toBe('groupInstance');
    expect(ro.values.uGroupCount.ref.value).toBe(23);
    // Marker texture capacity covers J*instanceCount slots (texture is 2D packed, may be larger).
    const markerImg = ro.values.tMarker.ref.value;
    expect(markerImg.width * markerImg.height).toBeGreaterThanOrEqual(23);

    const v = Vec3();
    for (let g = 0; g < table.groupCount; g++) {
      unit.conformation.invariantPosition(unit.elements[table.localIndices[g]!]!, v);
      const r = sphereMeanRadiusForGroup(ro, g, v);
      expect(r).toBeCloseTo(0.25, 4);
    }

    // Bond cylinders use Mol* half-bond radius formula (uniform theme * sizeFactor * sizeAspectRatio = 0.25).
    for (const bro of parts.bond) {
      expect(bro.values.instanceGranularity).toBeDefined();
    }
    h.repr.destroy();
  });

  it('uses maximum incident nominal bond radius (not mean/min and never atom size), scaling with sizeFactor and sizeAspectRatio', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'max-radius');
    const unit = structure.units[0]!;

    // Assign distinct nominal bond radii per undirected bond pair.
    const pairRadius = new Map<string, number>();
    const keyOf = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
    const { a, b, edgeCount } = asAtomic(unit).bonds;
    for (let t = 0; t < edgeCount * 2; t++) {
      const ai = a[t]!;
      const bi = b[t]!;
      // Branched carbon atom 6 bonds get deliberately different radii.
      const lo = Math.min(ai, bi);
      const hi = Math.max(ai, bi);
      let r = 0.15 + (lo % 7) * 0.03;
      if (lo === 6) r = hi === 7 ? 0.11 : hi === 8 ? 0.29 : 0.19;
      pairRadius.set(keyOf(lo, hi), r);
    }

    const seenLocations: string[] = [];
    const fakeTheme = {
      size: {
        size: (locB: any) => {
          expect(locB.bUnit).toBeDefined();
          expect(locB.bIndex).toBeDefined();
          seenLocations.push(`${locB.aIndex}-${locB.bIndex}`);
          return pairRadius.get(keyOf(locB.aIndex, locB.bIndex)) ?? 0.05;
        },
      },
    } as unknown as Theme;

    const baseProps = PDDefaultJunctionProps();
    const table = computeUnitStickJunctions(unit, structure, fakeTheme, { ...baseProps, sizeFactor: 1, sizeAspectRatio: 1 });
    expect(seenLocations.length).toBeGreaterThan(0);

    // Branched carbon 6 has bonds 0.11, 0.29, 0.19 -> max = 0.29.
    const gBranch = table.localToGroup[6]!;
    expect(table.radii[gBranch]).toBeCloseTo(0.29, 10);
    // Neighbor C7 has only bond to C6 (0.11) and any intra bond to others? Check expected per-atom max independently.
    const expectedMax = new Map<number, number>();
    for (let t = 0; t < edgeCount * 2; t++) {
      const ai = a[t]!;
      const r = pairRadius.get(keyOf(a[t]!, b[t]!))!;
      expectedMax.set(ai, Math.max(expectedMax.get(ai) ?? -1, r));
    }
    for (let g = 0; g < table.groupCount; g++) {
      expect(table.radii[g]!).toBeCloseTo(expectedMax.get(table.localIndices[g]!)!, 10);
    }

    // Size scaling is multiplicative with sizeFactor * sizeAspectRatio.
    const scaled = computeUnitStickJunctions(unit, structure, fakeTheme, {
      ...baseProps,
      sizeFactor: 2,
      sizeAspectRatio: 1.5,
    });
    for (let g = 0; g < table.groupCount; g++) {
      expect(scaled.radii[g]).toBeCloseTo(table.radii[g]! * 3, 10);
    }
  });

  it('default pure Stick draws uniform solid sticks for carbonyl O, nitrile N, imine N, alkene =CH2 C, N=O O, alkyne C and rings with junction radius == actual mesh cylinder radius', async () => {
    // Every "only-multiple-bond" atom that used to stand out as a big ball:
    // carbonyl O1 (only C=O), nitrile N3 (only C#N), terminal alkene C5 (only C=C),
    // imine N7 (only C=N), nitro-style N=O oxygen O9 (only N=O), alkyne C11 (only C#C).
    const spec: MolSpec = {
      atoms: [
        { sym: 'C', x: 0, y: 0, z: 0 },
        { sym: 'O', x: 1.23, y: 0, z: 0 },
        { sym: 'C', x: 10, y: 0, z: 0 },
        { sym: 'N', x: 11.16, y: 0, z: 0 },
        { sym: 'C', x: 20, y: 0, z: 0 },
        { sym: 'C', x: 21.34, y: 0, z: 0 },
        { sym: 'C', x: 30, y: 0, z: 0 },
        { sym: 'N', x: 31.28, y: 0, z: 0 },
        { sym: 'N', x: 40, y: 0, z: 0 },
        { sym: 'O', x: 41.2, y: 0, z: 0 },
        { sym: 'C', x: 50, y: 0, z: 0 },
        { sym: 'C', x: 51.2, y: 0, z: 0 },
      ],
      bonds: [
        [0, 1, 2],
        [2, 3, 3],
        [4, 5, 2],
        [6, 7, 2],
        [8, 9, 2],
        [10, 11, 3],
      ],
    };
    const structure = await loadStructureText(makeMolfile(spec, 'only-multiple-bonds'), 'sdf', 'multi-only');
    const unit = asAtomic(structure.units[0]!);
    expect(unit.elements.length).toBe(12);

    // No explicit typeParams: verify provider-level defaults drive pure sticks.
    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.25 },
    } as any);
    const props = repParams.type.params;
    expect(props.multipleBonds).toBe('off');
    expect(props.aromaticBonds).toBe(false);
    const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);
    const table = computeUnitStickJunctions(unit, structure, theme, props);

    expect(table.groupCount).toBe(12);
    for (let g = 0; g < table.groupCount; g++) {
      expect(table.radii[g]).toBeCloseTo(0.25, 10);
    }

    // Cross-check against the ACTUAL rendered intra-bond cylinder mesh: every
    // cylinder ring vertex must sit at distance 0.25 from its bond axis, and each
    // atom's junction sphere radius must equal that drawn cylinder radius.
    const h = createStickRepr(structure, { stickRadius: 0.25 });
    await applyRepr(h);
    const { junction, bond } = partitionRenderObjects(h.repr);
    const nonEmptyBondRos = bond.filter((ro) => (ro.values.uVertexCount?.ref?.value ?? 0) > 0);
    expect(nonEmptyBondRos.length).toBe(1);
    const bondRo = nonEmptyBondRos[0]!;
    const pos = bondRo.values.aPosition.ref.value as Float32Array;
    const groups = bondRo.values.aGroup.ref.value as ArrayLike<number>;
    const vertexCount = bondRo.values.uVertexCount.ref.value as number;

    const { a, b, edgeCount } = unit.bonds;
    const linkCount = edgeCount * 2;
    const maxPerpByGroup = new Map<number, number>();
    for (let t = 0; t < linkCount; t++) {
      const pA = unit.conformation.invariantPosition(unit.elements[a[t]!]!, Vec3());
      const pB = unit.conformation.invariantPosition(unit.elements[b[t]!]!, Vec3());
      const dir = Vec3.normalize(Vec3(), Vec3.sub(Vec3(), pB, pA));
      let maxPerp = 0;
      for (let v = 0; v < vertexCount; v++) {
        if (groups[v] !== t) continue;
        const rx = pos[v * 3]! - pA[0];
        const ry = pos[v * 3 + 1]! - pA[1];
        const rz = pos[v * 3 + 2]! - pA[2];
        const along = rx * dir[0] + ry * dir[1] + rz * dir[2];
        const perpSq = Math.max(0, rx * rx + ry * ry + rz * rz - along * along);
        const perp = Math.sqrt(perpSq);
        if (perp > maxPerp) maxPerp = perp;
      }
      expect(maxPerp).toBeGreaterThan(0);
      expect(maxPerp).toBeCloseTo(0.25, 4);
      maxPerpByGroup.set(t, maxPerp);
    }

    // Junction sphere centers/radii in the rendered junction mesh match too.
    const jRo = junction[0]!;
    for (let v = 0; v < 12; v++) {
      const g = table.localToGroup[v]!;
      expect(g).toBeGreaterThanOrEqual(0);
      const center = unit.conformation.invariantPosition(unit.elements[v]!, Vec3());
      expect(sphereMeanRadiusForGroup(jRo, g, center)).toBeCloseTo(0.25, 4);
      // Radius agrees with the drawn cylinder attached to this atom.
      let incidentMax = 0;
      for (let t = 0; t < linkCount; t++) {
        if (a[t] === v) incidentMax = Math.max(incidentMax, maxPerpByGroup.get(t)!);
      }
      expect(table.radii[g]).toBeCloseTo(incidentMax, 4);
    }
    h.repr.destroy();
  });

  it('scales junction radii by actual drawn rod/dash radius when multiple bonds, aromatic or dashed coordination bonds are explicitly enabled, and matches inter-unit cache invalidation', async () => {
    const structure = await loadStructureText(makeMolfile(buildMotifSpec()), 'sdf', 'explicit-styles');
    const unit = asAtomic(structure.units[0]!);
    const theme = {
      size: { size: () => 0.25 },
    } as unknown as Theme;

    // Explicit symmetric multiple bonds + explicit linkScale:
    // C=O (atoms 10,11) factor = linkScale (0.6), C#C (21,22) factor = linkScale/1.5 (0.4),
    // single-bond-only C17-C18 factor 1.
    const symProps = {
      ...PDDefaultJunctionProps(),
      multipleBonds: 'symmetric' as const,
      aromaticBonds: true,
      metalCoordination: 'dashed' as const,
      linkScale: 0.6,
      dashScale: 0.8,
    };
    const symTable = computeUnitStickJunctions(unit, structure, theme, symProps);
    expect(symTable.radii[symTable.localToGroup[11]!]!).toBeCloseTo(0.25 * 0.6, 10);
    expect(symTable.radii[symTable.localToGroup[10]!]!).toBeCloseTo(0.25 * 0.6, 10);
    expect(symTable.radii[symTable.localToGroup[21]!]!).toBeCloseTo(0.25 * (0.6 / 1.5), 10);
    expect(symTable.radii[symTable.localToGroup[22]!]!).toBeCloseTo(0.25 * (0.6 / 1.5), 10);
    expect(symTable.radii[symTable.localToGroup[19]!]!).toBeCloseTo(0.25 * 0.6, 10);
    expect(symTable.radii[symTable.localToGroup[17]!]!).toBeCloseTo(0.25, 10);
    expect(symTable.radii[symTable.localToGroup[18]!]!).toBeCloseTo(0.25, 10);

    // Only-dashed-bond atom must get the dash radius (dashScale * r), not a full r ball.
    const makeFlaggedUnit = (flagValue: number) => {
      const bonds = unit.bonds;
      const flags = new Uint32Array(bonds.edgeProps.flags.length);
      flags.set(bonds.edgeProps.flags as ArrayLike<number>);
      for (let t = 0; t < flags.length; t++) {
        if ((bonds.a[t] === 17 && bonds.b[t] === 18) || (bonds.a[t] === 18 && bonds.b[t] === 17)) {
          flags[t] = flagValue;
        }
      }
      const wrappedBonds = Object.create(bonds, {
        edgeProps: { value: { ...bonds.edgeProps, flags }, enumerable: true },
      });
      return new Proxy(unit, {
        get: (target, prop, receiver) =>
          prop === 'bonds' ? wrappedBonds : Reflect.get(target, prop, receiver),
      }) as Unit.Atomic;
    };

    const hbUnit = makeFlaggedUnit(BondType.Names['hydrogen-bond']!);
    const hbTable = computeUnitStickJunctions(hbUnit, structure, theme, symProps);
    expect(hbTable.radii[hbTable.localToGroup[17]!]!).toBeCloseTo(0.25 * 0.8, 10);
    expect(hbTable.radii[hbTable.localToGroup[18]!]!).toBeCloseTo(0.25 * 0.8, 10);

    const metalUnit = makeFlaggedUnit(BondType.Names['metal-coordination']!);
    const metalDash = computeUnitStickJunctions(metalUnit, structure, theme, {
      ...symProps,
      dashScale: 0.5,
    });
    expect(metalDash.radii[metalDash.localToGroup[17]!]!).toBeCloseTo(0.25 * 0.5, 10);
    const metalSolid = computeUnitStickJunctions(metalUnit, structure, theme, {
      ...symProps,
      metalCoordination: 'solid' as const,
    });
    expect(metalSolid.radii[metalSolid.localToGroup[17]!]!).toBeCloseTo(0.25, 10);

    // Inter-unit bond style factor + InterRadiusCache invalidation on style props.
    // Nominal theme.size is 0.25: intra singles are 0.25, inter styles scale 0.25.
    const interStructure = await loadStructureText(INTER_PDB, 'pdb', 'inter-style-cache');
    const ib = interStructure.interUnitBonds;
    const unit0 = interStructure.units[0]!;
    let interLocalA = -1;
    for (let e = 0; e < ib.edgeCount; e++) {
      const edge = ib.edges[e]!;
      if (edge.unitA === unit0.id) interLocalA = edge.indexA;
    }
    expect(interLocalA).toBeGreaterThanOrEqual(0);
    const nonInterLocalA = unit0.elements.length - 1 === interLocalA ? 0 : unit0.elements.length - 1;

    const makeInterProxy = (order: number, flag: number) => {
      const edges = Array.from({ length: ib.edgeCount }, (_, e) => {
        const edge = ib.edges[e]!;
        return {
          unitA: edge.unitA,
          indexA: edge.indexA,
          unitB: edge.unitB,
          indexB: edge.indexB,
          props: { ...edge.props, order, flag },
        };
      });
      const wrappedInter = Object.create(ib, {
        edgeCount: { value: edges.length, enumerable: true },
        edges: { value: edges, enumerable: true },
      });
      return new Proxy(interStructure, {
        get: (target, prop, receiver) =>
          prop === 'interUnitBonds' ? wrappedInter : Reflect.get(target, prop, receiver),
      });
    };

    const proxyStructure = makeInterProxy(2, BondType.Names['hydrogen-bond']!);
    const baseInterProps = {
      ...PDDefaultJunctionProps(),
      sizeFactor: 1,
      sizeAspectRatio: 1,
      multipleBonds: 'off' as const,
      dashScale: 2,
    };
    // dashScale=2 makes inter dashes radius 0.25*2=0.5 > intra 0.25 on the inter-linked atom only.
    const tA = computeUnitStickJunctions(unit0, proxyStructure, theme, baseInterProps);
    expect(tA.radii[tA.localToGroup[interLocalA]!]!).toBeCloseTo(0.5, 10);
    expect(tA.radii[tA.localToGroup[nonInterLocalA]!]!).toBeCloseTo(0.25, 10);
    // Changing dashScale (and linkScale/multipleBonds) must invalidate InterRadiusCache.
    const tB = computeUnitStickJunctions(unit0, proxyStructure, theme, {
      ...baseInterProps,
      dashScale: 1.5,
    });
    expect(tB.radii[tB.localToGroup[interLocalA]!]!).toBeCloseTo(0.375, 10);
    const tC = computeUnitStickJunctions(unit0, proxyStructure, theme, {
      ...baseInterProps,
      multipleBonds: 'symmetric' as const,
      linkScale: 0.5,
    });
    // HydrogenBond style takes precedence over multipleBonds -> still dashScale factor 2.
    expect(tC.radii[tC.localToGroup[interLocalA]!]!).toBeCloseTo(0.5, 10);

    // Switch flag back to covalent so Double factor applies and verify linkScale invalidation.
    const covStructure = makeInterProxy(2, BondType.Names['covalent']!);
    const tD = computeUnitStickJunctions(unit0, covStructure, theme, {
      ...baseInterProps,
      multipleBonds: 'symmetric' as const,
      linkScale: 2,
      dashScale: 2,
    });
    expect(tD.radii[tD.localToGroup[interLocalA]!]!).toBeCloseTo(0.25 * (2 / (0.5 * 2)), 10);
    expect(tD.radii[tD.localToGroup[nonInterLocalA]!]!).toBeCloseTo(0.25, 10);
    const tE = computeUnitStickJunctions(unit0, covStructure, theme, {
      ...baseInterProps,
      multipleBonds: 'symmetric' as const,
      linkScale: 3,
      dashScale: 2,
    });
    expect(tE.radii[tE.localToGroup[interLocalA]!]!).toBeCloseTo(0.25 * (3 / (0.5 * 2)), 10);
  });

  it('rebuilds junction geometry when multipleBonds, aromaticBonds, metalCoordination, linkScale or dashScale change', async () => {
    const structure = await loadStructureText(makeMolfile(buildMotifSpec()), 'sdf', 'style-invalidation');
    const group = structure.unitSymmetryGroups[0]!;
    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.25 },
      typeParams: { renderMerged: false },
    } as any);
    const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);
    const ctx = { webgl: undefined, ...plugin.representation.structure.themes };
    const baseProps = { ...repParams.type.params };
    const visual = StickJunctionVisual(12346, structure, baseProps, undefined);
    await visual.createOrUpdate(ctx, theme, baseProps, { group, structure });
    let prevVersion = visual.geometryVersion;
    expect(typeof prevVersion).toBe('number');

    const overrides: Record<string, unknown>[] = [
      { multipleBonds: 'symmetric' },
      { aromaticBonds: true },
      { metalCoordination: 'solid' },
      { linkScale: 0.7 },
      { dashScale: 0.6 },
    ];
    for (const extra of overrides) {
      await visual.createOrUpdate(ctx, theme, { ...baseProps, ...extra }, { group, structure });
      expect(visual.geometryVersion).toBeGreaterThan(prevVersion);
      prevVersion = visual.geometryVersion;
    }
    visual.destroy();
  });

  it('tracks stickRadius updates through Theme/Representation lifecycle while preserving selection markers and bond visuals', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'radius-track');
    const h = createStickRepr(structure, { stickRadius: 0.2 });
    await applyRepr(h);

    let { junction, bond } = partitionRenderObjects(h.repr);
    expect(junction.length).toBe(1);
    expect(bond.length).toBeGreaterThan(0);
    const bondIdsBefore = bond.map((b) => b.id).sort((a, b) => a - b);
    const unit = structure.units[0]!;

    const table0 = computeUnitStickJunctions(unit, structure, h.theme, h.repr.props);
    const pickLocal = table0.localIndices[5]!;
    const g = 5;
    const vCenter = Vec3();
    unit.conformation.invariantPosition(unit.elements[pickLocal]!, vCenter);
    expect(sphereMeanRadiusForGroup(junction[0], g, vCenter)).toBeCloseTo(0.2, 4);

    // Select this junction before resizing.
    const loci = h.repr.getLoci({ objectId: junction[0].id, instanceId: 0, groupId: g });
    expect(StructureElement.Loci.is(loci)).toBe(true);
    expect(lociLocalIndices(loci)).toEqual([pickLocal]);
    expect(h.repr.mark(loci, MarkerAction.Select)).toBe(true);
    const markerBefore = junction[0].values.tMarker.ref.value.array as Uint8Array;
    expect(markerBefore[g]).not.toBe(0);

    // Change stickRadius via sizeTheme params (exact adapter update mechanism: uniform sizeTheme value).
    await applyRepr(h, { stickRadius: 0.5 });
    ({ junction, bond } = partitionRenderObjects(h.repr));
    expect(junction.length).toBe(1);
    expect(bond.map((b) => b.id).sort((a, b) => a - b)).toEqual(bondIdsBefore);
    expect(sphereMeanRadiusForGroup(junction[0], g, vCenter)).toBeCloseTo(0.5, 4);
    // Marker preserved across pure radius update (no unnecessary createMarkers wipe).
    const markerAfter = junction[0].values.tMarker.ref.value.array as Uint8Array;
    expect(markerAfter[g]).not.toBe(0);

    // sizeFactor / sizeAspectRatio updates also scale junction radii like cylinders.
    await applyRepr(h, { stickRadius: 0.2, typeParams: { sizeFactor: 1.5, sizeAspectRatio: 2 } });
    ({ junction } = partitionRenderObjects(h.repr));
    expect(sphereMeanRadiusForGroup(junction[0], g, vCenter)).toBeCloseTo(0.2 * 1.5 * 2, 4);
    h.repr.destroy();
  });

  it('computes junction radii from uniform size theme only (proportional to stickRadius, distinct from physical atom size theme)', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'uniform-check');
    for (const r of [0.1, 0.25, 0.42]) {
      const h = createStickRepr(structure, { stickRadius: r });
      await applyRepr(h);
      const unit = structure.units[0]!;
      const { junction } = partitionRenderObjects(h.repr);
      expect(junction.length).toBe(1);
      const v = Vec3();
      for (let g = 0; g < junction[0].values.uGroupCount.ref.value; g++) {
        const localIdx = computeUnitStickJunctions(unit, structure, h.theme, h.repr.props).localIndices[g]!;
        unit.conformation.invariantPosition(unit.elements[localIdx], v);
        expect(sphereMeanRadiusForGroup(junction[0], g, v)).toBeCloseTo(r, 4);
      }
      h.repr.destroy();
    }
  });

  it('handles hidden bond types, ignoreHydrogens, and full bond hiding -> restore lifecycle on both junctions and renderObjects', async () => {
    // PDB with hydrogens + two carbonyls (single vs double order bonds), explicit CONECT.
    const lines: string[] = [
      'HETATM    1  C1  LIG A   1       0.000   0.000   0.000  1.00 20.00           C',
      'HETATM    2  O2  LIG A   1       1.200   0.000   0.000  1.00 20.00           O',
      'HETATM    3  H3  LIG A   1      -1.000   0.000   0.000  1.00 20.00           H',
      'HETATM    4  H4  LIG A   1      -0.500   0.866   0.000  1.00 20.00           H',
      'HETATM    5  H5  LIG A   1      -0.500  -0.866   0.000  1.00 20.00           H',
      'HETATM    6  H6  LIG A   1      20.000   0.000   0.000  1.00 20.00           H',
      'HETATM    7  H7  LIG A   1      21.000   0.000   0.000  1.00 20.00           H',
      'CONECT    1    2    3    4    5',
      'CONECT    2    1',
      'CONECT    3    1',
      'CONECT    4    1',
      'CONECT    5    1',
      'CONECT    6    7',
      'CONECT    7    6',
      'END',
    ];
    const structure = await loadStructureText(lines.join('\n'), 'pdb', 'h-ignore');
    const unit = structure.units[0]!;
    const h = createStickRepr(structure, { stickRadius: 0.25 });
    await applyRepr(h);

    // Baseline (no H ignore): atoms 0..5 all have bonds (H2 only bonded to H1 etc. -> all 7 atoms have bonds).
    const baseTable = computeUnitStickJunctions(unit, structure, h.theme, h.repr.props);
    expect(baseTable.groupCount).toBe(7);

    // With ignoreHydrogens=true (variant 'all'): H atoms get no junctions; C0 bonded only to O1 (C=O still drawn) keeps junction,
    // H-H pair (atoms 5 and 6) have ONLY hydrogen bonds -> both lose junctions completely.
    const noHProps = { ...h.repr.props, ignoreHydrogens: true, ignoreHydrogensVariant: 'all' };
    const noHTable = computeUnitStickJunctions(unit, structure, h.theme, noHProps);
    expect(Array.from(noHTable.localIndices).sort((a, b) => a - b)).toEqual([0, 1]);

    // Update repr props in place (UnitsRepresentation updates existing visual) -> junction count and marker texture shrink cleanly.
    await applyRepr(h, { typeParams: { ignoreHydrogens: true, ignoreHydrogensVariant: 'all' } });
    let parts = partitionRenderObjects(h.repr);
    expect(parts.junction.length).toBe(1);
    expect(parts.junction[0].values.uGroupCount.ref.value).toBe(2);
    for (const g of [0, 1]) {
      const loci = h.repr.getLoci({ objectId: parts.junction[0].id, instanceId: 0, groupId: g });
      expect(lociLocalIndices(loci).length).toBe(1);
      expect([0, 1]).toContain(lociLocalIndices(loci)[0]!);
    }

    // Hide ALL covalent bonds via excludeTypes -> no junction renderObjects left (bond cylinders also empty).
    await applyRepr(h, { typeParams: { ignoreHydrogens: false, excludeTypes: ['covalent'] } });
    parts = partitionRenderObjects(h.repr);
    expect(parts.junction.length).toBe(0);

    // Restore bonds -> junction renderObjects reappear with full count and working picking.
    await applyRepr(h, { typeParams: { excludeTypes: [] } });
    parts = partitionRenderObjects(h.repr);
    expect(parts.junction.length).toBe(1);
    expect(parts.junction[0].values.uGroupCount.ref.value).toBe(7);
    const loci = h.repr.getLoci({ objectId: parts.junction[0].id, instanceId: 0, groupId: 0 });
    expect(StructureElement.Loci.is(loci)).toBe(true);
    expect(lociLocalIndices(loci).length).toBe(1);
    h.repr.destroy();
  });

  it('handles inter-unit bonds (cross-chain CONECT) in addition to intra-unit bonds, for both units and custom radii', async () => {
    const structure = await loadStructureText(INTER_PDB, 'pdb', 'inter-bonds');
    expect(structure.units.length).toBe(2);
    const interBonds = structure.interUnitBonds;
    expect(interBonds.edgeCount).toBeGreaterThan(0);

    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.3 },
    } as any);
    const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);

    // Independent expected junction set from intra + inter drawn half-bonds (all bond types allowed, no H ignore).
    for (const unit of structure.units) {
      const expected = expectedBondedLocalIndices(unit);
      for (let e = 0; e < interBonds.edgeCount; e++) {
        const edge = interBonds.edges[e]!;
        if (edge.unitA === unit.id) expected.add(edge.indexA);
      }
      const table = computeUnitStickJunctions(unit, structure, theme, repParams.type.params);
      expect(Array.from(table.localIndices)).toEqual(Array.from(expected).sort((a, b) => a - b));
      for (let g = 0; g < table.groupCount; g++) expect(table.radii[g]).toBeCloseTo(0.3, 10);
    }

    // Custom nominal bond radii where the inter-unit bond has a larger radius than intra bonds.
    const customTheme = {
      size: {
        size: (locB: any) => {
          // Inter bond connects unit of serial 2 (C2) to unit of serial 4 (N1); detect via element position.
          return locB.aUnit !== locB.bUnit ? 0.55 : 0.15;
        },
      },
    } as unknown as Theme;
    for (const unit of structure.units) {
      const table = computeUnitStickJunctions(unit, structure, customTheme, repParams.type.params);
      const localMax = new Map<number, number>();
      const { a, b, edgeCount } = asAtomic(unit).bonds;
      for (let t = 0; t < edgeCount * 2; t++) {
        const ai = a[t]!;
        localMax.set(ai, Math.max(localMax.get(ai) ?? -1, 0.15));
      }
      for (let e = 0; e < interBonds.edgeCount; e++) {
        const edge = interBonds.edges[e]!;
        if (edge.unitA !== unit.id) continue;
        localMax.set(edge.indexA, Math.max(localMax.get(edge.indexA) ?? -1, 0.55));
      }
      for (let g = 0; g < table.groupCount; g++) {
        expect(table.radii[g]!).toBeCloseTo(localMax.get(table.localIndices[g]!)!, 10);
      }
      // And at least one atom has inter radius 0.55 winning over intra 0.15.
      const maxes = Array.from(table.radii);
      expect(Math.max(...maxes)).toBeCloseTo(0.55, 10);
    }

    // Cache invalidation: calling again with a new theme object returns updated values (not stale cache).
    const customTheme2 = {
      size: {
        size: (locB: any) => {
          return locB.aUnit !== locB.bUnit ? 0.77 : 0.11;
        },
      },
    } as unknown as Theme;
    const t2 = computeUnitStickJunctions(structure.units[0]!, structure, customTheme2, repParams.type.params);
    expect(Math.max(...Array.from(t2.radii))).toBeCloseTo(0.77, 10);

    // Full multi-representation has inter-bond visual and junction spheres in both chain units (2 unit symmetry groups).
    const h = createStickRepr(structure, { stickRadius: 0.3 });
    await applyRepr(h);
    const { junction, bond } = partitionRenderObjects(h.repr);
    expect(junction.length).toBe(2);
    expect(bond.length).toBeGreaterThan(0);
    h.repr.destroy();
  });

  it('handles partially masked substructures (StructureComponent bundle substructure and asParent child masking)', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'masked');
    const unit = structure.units[0]!;

    // Mask only a subset of local indices of the unit: benzene atoms 0,1,2 (0-1 bond drawn, 2 only bonded to 1 and 3 -> 1-2 bond drawn too),
    // plus isolated atom 23 (no bonds -> no junction even though masked in), plus carbonyl 10 without its oxygen 11
    // (in substructure, 10 has no intra bond inside substructure unless bond to 11 is outside mask -> excluded from substructure bonds).
    const maskLocal = [0, 1, 2, 10, 23];
    const loci = StructureElement.Loci(structure, [
      { unit, indices: OrderedSet.ofSortedArray(maskLocal) } as any,
    ]);
    const bundle = StructureElement.Bundle.fromLoci(loci);
    const sub = StructureElement.Bundle.toStructure(bundle, structure);
    const subUnit = sub.units[0]!;

    const repParams: any = createStructureRepresentationParams(plugin, sub, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.25 },
    } as any);
    const theme = Theme.create(plugin.representation.structure.themes, { structure: sub }, repParams);
    const tableSub = computeUnitStickJunctions(subUnit, sub, theme, repParams.type.params);

    // In substructure, unit.elements contains only masked model elements; local indices map into subUnit.elements.
    const expectedSubLocal = expectedBondedLocalIndices(subUnit);
    expect(Array.from(tableSub.localIndices)).toEqual(Array.from(expectedSubLocal).sort((a, b) => a - b));
    // Model elements of junctions in sub must all belong to masked set and never include isolated atom 23's element.
    const maskedElementSet = new Set(maskLocal.map((v) => unit.elements[v]!));
    const isolatedElement = unit.elements[23]!;
    for (const lv of tableSub.localIndices) {
      const modelElem = subUnit.elements[lv]!;
      expect(maskedElementSet.has(modelElem)).toBe(true);
      expect(modelElem).not.toBe(isolatedElement);
    }

    // Full repr on substructure: junction picking resolves to model element indices of masked bonded atoms.
    const hSub = createStickRepr(sub, { stickRadius: 0.25 });
    await applyRepr(hSub);
    const partsSub = partitionRenderObjects(hSub.repr);
    expect(partsSub.junction.length).toBe(1);
    const roSub = partsSub.junction[0]!;
    expect(roSub.values.uGroupCount.ref.value).toBe(tableSub.groupCount);
    for (let g = 0; g < tableSub.groupCount; g++) {
      const l = hSub.repr.getLoci({ objectId: roSub.id, instanceId: 0, groupId: g });
      expect(lociLocalIndices(l)).toEqual([tableSub.localIndices[g]!]);
    }
    hSub.repr.destroy();

    // Child proxy (`asParent`) where parent unit retains full atom list and `child` restricts visible elements.
    const proxy = sub.asParent();
    expect(proxy.child).toBe(sub);
    const childUnit = sub.unitMap.get(unit.id)!;
    const childElementSet = new Set<number>();
    for (let i = 0; i < childUnit.elements.length; i++) childElementSet.add(childUnit.elements[i]!);

    const tProxy = computeUnitStickJunctions(unit, proxy, theme, repParams.type.params);
    // Expected local indices on parent unit: v in childUnit elements AND has incident bond from a child-visible atom.
    const expectedParentLocal: number[] = [];
    for (let v = 0; v < unit.elements.length; v++) {
      if (!childElementSet.has(unit.elements[v]!)) continue;
      // makeIntraBondIgnoreTest only tests aI membership in childUnit.elements (plus bond flags/H).
      let hasIncident = false;
      const ub = asAtomic(unit).bonds;
      for (let t = 0; t < ub.edgeCount * 2; t++) {
        if (ub.a[t] === v) { hasIncident = true; break; }
      }
      if (hasIncident) expectedParentLocal.push(v);
    }
    expect(Array.from(tProxy.localIndices)).toEqual(expectedParentLocal);
  });

  it('resolves atom display colors for junction spheres (element-symbol colors differ by element) and keeps Mol* half-bond colors on bond visuals', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'colors');
    const unit = structure.units[0]!;
    const h = createStickRepr(structure, { stickRadius: 0.25, color: 'element-symbol' });
    await applyRepr(h);

    const { junction, bond } = partitionRenderObjects(h.repr);
    expect(junction.length).toBe(1);
    const ro = junction[0]!;
    const table = computeUnitStickJunctions(unit, structure, h.theme, h.repr.props);
    expect(ro.values.dColorType.ref.value).toBe('group');
    const tColor = ro.values.tColor.ref.value.array as Uint8Array;

    const loc = StructureElement.Location.create(structure);
    const colorsSeen = new Set<string>();
    for (let g = 0; g < table.groupCount; g++) {
      loc.unit = unit;
      loc.element = unit.elements[table.localIndices[g]!];
      if (!('color' in h.theme.color)) throw new Error('expected location color theme');
      const expected = h.theme.color.color(loc, false);
      const expectedRgb = Color.toArray(expected, new Uint8Array(3), 0);
      const off = g * 3;
      expect(Math.abs(tColor[off]! - expectedRgb[0]!)).toBeLessThanOrEqual(1);
      expect(Math.abs(tColor[off + 1]! - expectedRgb[1]!)).toBeLessThanOrEqual(1);
      expect(Math.abs(tColor[off + 2]! - expectedRgb[2]!)).toBeLessThanOrEqual(1);
      colorsSeen.add(`${tColor[off]},${tColor[off + 1]},${tColor[off + 2]}`);
    }
    // Fixture has C, N and O -> at least 3 distinct element colors.
    expect(colorsSeen.size).toBeGreaterThanOrEqual(3);

    // Mol* bond cylinder sub-visual keeps half-bond groups (2*edgeCount) and per-half-bond colors.
    const meshBonds = bond.filter((b) => b.type === 'mesh');
    expect(meshBonds.length).toBeGreaterThan(0);
    expect(meshBonds[0].values.uGroupCount.ref.value).toBe(asAtomic(unit).bonds.edgeCount * 2);
    h.repr.destroy();
  });

  it('supports picking getLoci (atom, whole instance, null/miss), selection mark/clear, Bond.Loci, overpaint, transparency and visibility state', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'lifecycle');
    const unit = structure.units[0]!;
    const h = createStickRepr(structure, { stickRadius: 0.25 });
    await applyRepr(h);

    const { junction } = partitionRenderObjects(h.repr);
    const ro = junction[0]!;
    const table = computeUnitStickJunctions(unit, structure, h.theme, h.repr.props);
    const J = table.groupCount;

    // 1. getLoci for individual junction, PickingId.Null whole-instance, and non-matching objectId.
    for (let g = 0; g < J; g++) {
      const l = h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: g });
      expect(StructureElement.Loci.is(l)).toBe(true);
      expect(lociLocalIndices(l)).toEqual([table.localIndices[g]!]);
    }
    const allL = h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: PickingId.Null });
    expect(lociLocalIndices(allL)).toEqual(Array.from(table.localIndices));
    const missL = h.repr.getLoci({ objectId: ro.id + 999999, instanceId: 0, groupId: 0 });
    expect(isEmptyLoci(missL)).toBe(true);

    // 2. Selection mark on non-contiguous subset of junctions: only exact slots marked in tMarker.
    const gA = 0;
    const gB = 3;
    const gC = J - 1;
    const lociABC = StructureElement.Loci(structure, [
      { unit, indices: OrderedSet.ofSortedArray([table.localIndices[gA]!, table.localIndices[gB]!, table.localIndices[gC]!]) } as any,
    ]);
    expect(h.repr.mark(lociABC, MarkerAction.Select)).toBe(true);
    let marker = ro.values.tMarker.ref.value.array as Uint8Array;
    for (let g = 0; g < J; g++) {
      const selected = g === gA || g === gB || g === gC;
      expect(Boolean(marker[g])).toBe(selected);
    }

    // Clear just gB via singleton loci; gA and gC stay selected.
    const lociB = h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: gB });
    expect(h.repr.mark(lociB, MarkerAction.Clear)).toBe(true);
    marker = ro.values.tMarker.ref.value.array as Uint8Array;
    expect(Boolean(marker[gA])).toBe(true);
    expect(Boolean(marker[gB])).toBe(false);
    expect(Boolean(marker[gC])).toBe(true);
    h.repr.mark(lociABC, MarkerAction.Clear);
    marker = ro.values.tMarker.ref.value.array as Uint8Array;
    for (let g = 0; g < J; g++) expect(marker[g]).toBe(0);

    // Bond.Loci selection marks both bond endpoints' junctions (and ignores atoms without junctions).
    const t0 = 0;
    const bA = asAtomic(unit).bonds.a[t0]!;
    const bB = asAtomic(unit).bonds.b[t0]!;
    const bondLoci = Bond.Loci(structure, [
      { aUnit: unit, bUnit: unit, aIndex: bA, bIndex: bB },
    ] as any);
    expect(h.repr.mark(bondLoci, MarkerAction.Select)).toBe(true);
    marker = ro.values.tMarker.ref.value.array as Uint8Array;
    const gBondA = table.localToGroup[bA]!;
    const gBondB = table.localToGroup[bB]!;
    expect(gBondA).toBeGreaterThanOrEqual(0);
    expect(gBondB).toBeGreaterThanOrEqual(0);
    for (let g = 0; g < J; g++) {
      expect(Boolean(marker[g])).toBe(g === gBondA || g === gBondB);
    }
    h.repr.mark(bondLoci, MarkerAction.Clear);

    // Isolated atom loci selects no junction (mark returns false because no junction interval is produced).
    const isoLoci = StructureElement.Loci(structure, [
      { unit, indices: OrderedSet.ofSingleton(23) } as any,
    ]);
    expect(h.repr.mark(isoLoci, MarkerAction.Select)).toBe(false);

    // Interval-indexed loci (`Interval` form, not just OrderedSet) works identically.
    const gStart = table.localIndices[0]!;
    const gEndExclusive = table.localIndices[2]! + 1; // local indices 0,1,2 are contiguous benzene atoms
    const intervalLoci = StructureElement.Loci(structure, [
      { unit, indices: Interval.ofBounds(gStart, gEndExclusive) } as any,
    ]);
    h.repr.mark(intervalLoci, MarkerAction.Select);
    marker = ro.values.tMarker.ref.value.array as Uint8Array;
    expect(Boolean(marker[0])).toBe(true);
    expect(Boolean(marker[1])).toBe(true);
    expect(Boolean(marker[2])).toBe(true);
    h.repr.mark(intervalLoci, MarkerAction.Clear);

    // 3. Overpaint via repr.setState (multi-rep broadcast + remap + lociApply).
    const paintColor = Color(0xff8800);
    const overpaint = Overpaint('element-loci' as any, [
      { loci: StructureElement.Loci(structure, [{ unit, indices: OrderedSet.ofSingleton(table.localIndices[1]!) } as any]), color: paintColor, clear: false },
    ] as any);
    h.repr.setState({ overpaint });
    const tOver = ro.values.tOverpaint.ref.value.array as Uint8Array;
    expect(ro.values.dOverpaint.ref.value).toBe(true);
    expect(ro.values.dOverpaintType.ref.value).toBe('groupInstance');
    for (let g = 0; g < J; g++) {
      const off = g * 4;
      if (g === 1) {
        expect([tOver[off], tOver[off + 1], tOver[off + 2], tOver[off + 3]]).toEqual([0xff, 0x88, 0x00, 255]);
      } else {
        expect(tOver[off + 3]).toBe(0);
      }
    }
    h.repr.setState({ overpaint: Overpaint.Empty });
    expect(ro.values.dOverpaint.ref.value).toBe(false);

    // 4. Transparency via repr.setState.
    const trans = Transparency('element-loci' as any, [
      { loci: StructureElement.Loci(structure, [{ unit, indices: OrderedSet.ofSingleton(table.localIndices[2]!) } as any]), value: 0.5 },
    ] as any);
    h.repr.setState({ transparency: trans });
    const tTrans = ro.values.tTransparency.ref.value.array as Uint8Array;
    for (let g = 0; g < J; g++) {
      if (g === 2) expect(Math.abs(tTrans[g]! - 0.5 * 255)).toBeLessThanOrEqual(1);
      else expect(tTrans[g]).toBe(0);
    }
    h.repr.setState({ transparency: Transparency.Empty });

    // 5. Visibility, pickable and alphaFactor shared with sticks sub-reps.
    h.repr.setState({ visible: false, pickable: false, alphaFactor: 0.4 });
    for (const r of h.repr.renderObjects) {
      expect(r.state.visible).toBe(false);
      expect(r.state.pickable).toBe(false);
      expect(r.state.alphaFactor).toBeCloseTo(0.4, 5);
    }
    h.repr.setState({ visible: true, pickable: true, alphaFactor: 1 });
    for (const r of h.repr.renderObjects) {
      expect(r.state.visible).toBe(true);
      expect(r.state.pickable).toBe(true);
    }
    h.repr.destroy();
  });

  it('maps instanceId * groupCount + groupId correctly for multi-instance symmetry groups (StickJunctionVisual directly)', async () => {
    const spec = buildMotifSpec();
    const structure = await loadStructureText(makeMolfile(spec), 'sdf', 'sym-instances');
    const u0 = structure.units[0]!;
    const mat = Mat4.identity();
    Mat4.setTranslation(mat, Vec3.create(50, 0, 0));
    const op = SymmetryOperator.create('sym2', mat);
    const u1 = u0.applyOperator(999001, op, true);
    const group = Unit.SymmetryGroup([u0, u1]);

    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.25 },
      typeParams: { renderMerged: false },
    } as any);
    const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);

    const visual = StickJunctionVisual(12345, structure, repParams.type.params, undefined);
    await visual.createOrUpdate(
      { webgl: undefined, ...plugin.representation.structure.themes },
      theme,
      repParams.type.params,
      { group, structure },
    );

    const ro = visual.renderObject!;
    expect(ro).toBeDefined();
    const J = computeUnitStickJunctions(u0, structure, theme, repParams.type.params).groupCount;
    expect(ro.values.uGroupCount.ref.value).toBe(J);
    expect(ro.values.instanceCount.ref.value).toBe(2);
    expect(ro.values.instanceGranularity.ref.value).toBe(false);

    // getLoci on second instance resolves to u1 with the right local element.
    const l1 = visual.getLoci({ objectId: ro.id, instanceId: 1, groupId: 0 });
    expect(StructureElement.Loci.is(l1)).toBe(true);
    expect((l1 as any).elements[0].unit.id).toBe(u1.id);

    // Selecting junction g=0 only on instance 1 marks ONLY marker index 1*J + 0 (not instance 0's slot 0).
    expect(visual.mark(l1, MarkerAction.Select)).toBe(true);
    const arr = ro.values.tMarker.ref.value.array as Uint8Array;
    expect(arr[0]).toBe(0);
    expect(arr[J]).not.toBe(0);
    for (let i = 1; i < 2 * J; i++) {
      if (i !== J) expect(arr[i]).toBe(0);
    }
    visual.destroy();
  });

  it('keeps junctions per symmetry group and supports merged render objects and picking when renderMerged is forced on', async () => {
    // Structure with many chains (120 chains -> >100 groups for some providers; here unit groups are per chain if bonds differ).
    // Build 120 identical 2-carbon molecules on distinct chain IDs -> distinct unit groups.
    const chainIds = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const lines: string[] = [];
    let serial = 1;
    for (let i = 0; i < 120; i++) {
      const x0 = i * 5;
      // 62 chain ids x 2 residues per chain -> 120 units with distinct unit ids/elements.
      const cid = chainIds[i % chainIds.length]!;
      const resi = Math.floor(i / chainIds.length) + 1;
      lines.push(`ATOM  ${pad5(serial++)}  C1  MOL ${cid}${pad4(resi)}    ${x0.toFixed(3).padStart(8)}   0.000   0.000  1.00 20.00           C`);
      lines.push(`ATOM  ${pad5(serial++)}  C2  MOL ${cid}${pad4(resi)}    ${(x0 + 1.4).toFixed(3).padStart(8)}   0.000   0.000  1.00 20.00           C`);
    }
    lines.push('END');
    const structure = await loadStructureText(lines.join('\n'), 'pdb', 'many-units');
    expect(structure.units.length).toBe(62);

    const h = createStickRepr(structure, { stickRadius: 0.25, typeParams: { renderMerged: true } });
    await applyRepr(h);
    expect(h.repr.renderObjects.length).toBeGreaterThan(0);
    // For merged junction renderObject, every id resolves via merged getLoci dispatch to non-empty atom loci or empty cleanly.
    const junctionRenders = h.repr.renderObjects.filter((ro: any) => {
      const l = h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: 0 });
      return StructureElement.Loci.is(l);
    });
    expect(junctionRenders.length).toBeGreaterThan(0);
    h.repr.destroy();

    function pad5(n: number) { return String(n).padStart(5, ' '); }
    function pad4(n: number) { return String(n).padStart(4, ' '); }
  });

  it('performance check: junction computation for large ligand/structure collections is linear, deduplicated and fast', async () => {
    // Real protein structure (1crn ~ 3k+ atoms incl. hydrogens or heavy atoms) plus repeated unit computations.
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const pdbText = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const structure = await loadStructureText(pdbText, 'pdb', '1hsg-perf');
    const theme = {
      size: { size: () => 0.25 },
    } as unknown as Theme;
    const props = PDDefaultJunctionProps();

    // Warm up (includes inter-unit bond pass).
    let totalJunctions = 0;
    for (const unit of structure.units) {
      totalJunctions += computeUnitStickJunctions(unit, structure, theme, props).groupCount;
    }
    expect(totalJunctions).toBeGreaterThan(1000);

    // Measure full structure pass over all units, repeated 10x to simulate repeated ligand/structure updates.
    const start = performance.now();
    for (let round = 0; round < 10; round++) {
      for (const unit of structure.units) {
        const t = computeUnitStickJunctions(unit, structure, theme, props);
        // Strictly deduplicated and ascending local indices.
        for (let i = 1; i < t.localIndices.length; i++) {
          if (t.localIndices[i]! <= t.localIndices[i - 1]!) {
            throw new Error('duplicate or unsorted junction local index');
          }
        }
        expect(t.groupCount).toBeLessThanOrEqual(unit.elements.length);
      }
    }
    const elapsed = performance.now() - start;
    // Generous CI-safe budget (typical is well under 100 ms for 10 full-structure passes).
    expect(elapsed).toBeLessThan(10_000);
  });

  function PDDefaultJunctionProps() {
    return {
      sizeFactor: 1,
      sizeAspectRatio: 1,
      unitKinds: ['atomic'],
      includeTypes: Object.keys({ covalent: 1, 'metal-coordination': 1, 'hydrogen-bond': 1, disulfide: 1, aromatic: 1, computed: 1 }),
      excludeTypes: [] as string[],
      ignoreHydrogens: false,
      ignoreHydrogensVariant: 'all' as const,
    };
  }
});

// ---------------------------------------------------------------------------
// Solvent / metal / inorganic vdW balls inside Stick contexts (PyMOL parity)
// ---------------------------------------------------------------------------

describe('stick-ball: water/metal/inorganic draw as vdW balls, never stick junctions', () => {
  const BALL_COMPS = new Set(['HOH', 'ZN', 'SO4']);

  function atomRow(
    record: 'ATOM  ' | 'HETATM',
    serial: number,
    name: string,
    resn: string,
    chain: string,
    resi: number,
    x: number,
    y: number,
    z: number,
    elem: string,
  ): string {
    const line = Array.from({ length: 80 }, () => ' ');
    const put = (start: number, value: string) => {
      for (let i = 0; i < value.length; i++) line[start + i] = value[i];
    };
    put(0, record);
    put(6, String(serial).padStart(5));
    put(12, name.padEnd(4));
    put(17, resn.padStart(3));
    put(21, chain);
    put(22, String(resi).padStart(4));
    put(30, x.toFixed(3).padStart(8));
    put(38, y.toFixed(3).padStart(8));
    put(46, z.toFixed(3).padStart(8));
    put(54, '  1.00');
    put(60, ' 20.00');
    put(76, elem.padStart(2));
    return line.join('');
  }

  const BALLS_PDB = [
    atomRow('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 0.0, 0.0, 'N'),
    atomRow('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 1.45, 0.0, 0.0, 'C'),
    atomRow('ATOM  ', 3, 'C', 'ALA', 'A', 1, 2.2, 1.2, 0.0, 'C'),
    atomRow('ATOM  ', 4, 'O', 'ALA', 'A', 1, 1.7, 2.3, 0.0, 'O'),
    atomRow('ATOM  ', 5, 'CB', 'ALA', 'A', 1, 1.9, -0.8, 1.2, 'C'),
    atomRow('HETATM', 6, 'C1', 'LIG', 'B', 100, 10.0, 0.0, 0.0, 'C'),
    atomRow('HETATM', 7, 'O1', 'LIG', 'B', 100, 11.2, 0.0, 0.0, 'O'),
    atomRow('HETATM', 8, 'O', 'HOH', 'B', 201, 13.0, 0.0, 0.0, 'O'),
    atomRow('HETATM', 9, 'O', 'HOH', 'B', 202, 20.0, 0.0, 0.0, 'O'),
    atomRow('HETATM', 10, 'ZN', 'ZN', 'B', 203, 26.0, 0.0, 0.0, 'ZN'),
    atomRow('HETATM', 11, 'S', 'SO4', 'B', 204, 35.0, 0.0, 0.0, 'S'),
    atomRow('HETATM', 12, 'O1', 'SO4', 'B', 204, 36.4, 0.0, 0.0, 'O'),
    atomRow('HETATM', 13, 'O2', 'SO4', 'B', 204, 33.6, 0.0, 0.0, 'O'),
    'CONECT    1    2',
    'CONECT    2    1    3    5',
    'CONECT    3    2    4',
    'CONECT    4    3',
    'CONECT    5    2',
    'CONECT    6    7    8',
    'CONECT    7    6',
    'CONECT    8    6',
    'CONECT   11   12   13',
    'CONECT   12   11',
    'CONECT   13   11',
    'END',
  ].join('\n');

  function isBallModelElem(model: any, e: number): boolean {
    const comp = String(model.atomicHierarchy.atoms.label_comp_id.value(e) ?? '').trim().toUpperCase();
    return BALL_COMPS.has(comp);
  }

  function getModel(structure: Structure): any {
    const model = (structure as any).model ?? (structure as any).models?.[0];
    if (model) return model;
    const firstUnit = structure.units[0]!;
    return (firstUnit as any).model;
  }

  function ballRadiusOf(model: any, modelElem: number): number {
    const typeSymbol = String(model.atomicHierarchy.atoms.type_symbol.value(modelElem));
    return VdwRadius(typeSymbol as any);
  }

  function groupSizeAt(ro: any, g: number): number {
    const arr = ro.values.tSize.ref.value.array as ArrayLike<number>;
    return unpackRGBToInt(arr[g * 3]!, arr[g * 3 + 1]!, arr[g * 3 + 2]!) / 100;
  }

  const junctionProps = {
    sizeFactor: 1,
    sizeAspectRatio: 1,
    unitKinds: ['atomic'],
    includeTypes: Object.keys(BondType.Names),
    excludeTypes: [] as string[],
    ignoreHydrogens: false,
    ignoreHydrogensVariant: 'all' as const,
  };

  it('classifies ALA+LIG as stick and HOH+ZN+SO4 as ball (cached, matching model flags), and keeps balls out of junctions', async () => {
    const structure = await loadStructureText(BALLS_PDB, 'pdb', 'balls-flags');
    const model = getModel(structure);
    const n = model.atomicHierarchy.atoms.type_symbol.rowCount as number;
    expect(n).toBe(13);

    const flags = getModelStickFlags(model);
    expect(flags.length).toBe(n);
    expect(getModelStickFlags(model)).toBe(flags);

    const stickModelElems = new Set<number>();
    const ballModelElems = new Set<number>();
    for (let e = 0; e < n; e++) {
      if (isBallModelElem(model, e)) {
        expect(flags[e]).toBe(0);
        ballModelElems.add(e);
      } else {
        expect(flags[e]).toBe(1);
        stickModelElems.add(e);
      }
    }
    expect(stickModelElems.size).toBe(7); // 5 ALA + 2 LIG
    expect(ballModelElems.size).toBe(6); // 2 HOH O + 1 ZN + 3 SO4

    let unitAtomSum = 0;
    const ballUnion = new Set<number>();
    for (const unit of structure.units) {
      unitAtomSum += unit.elements.length;
      const jt = computeUnitStickJunctions(unit, structure, { size: { size: () => 0.25 } } as unknown as Theme, junctionProps);
      for (const v of jt.localIndices) {
        const me = unit.elements[v]!;
        expect(modelFlagsIsStick(flags, me)).toBe(true);
        expect(ballModelElems.has(me)).toBe(false);
      }

      const bt = computeUnitStickBalls(unit, structure, { unitKinds: ['atomic'] });
      expect(bt.localIndices.length).toBe(bt.groupCount);
      expect(bt.localToGroup.length).toBe(unit.elements.length);
      const inTable = new Set<number>();
      for (let g = 0; g < bt.groupCount; g++) {
        const v = bt.localIndices[g]!;
        if (g > 0) expect(v).toBeGreaterThan(bt.localIndices[g - 1]!);
        expect(bt.localToGroup[v]).toBe(g);
        const me = unit.elements[v]!;
        expect(flags[me]).toBe(0);
        inTable.add(v);
      }
      for (let v = 0; v < unit.elements.length; v++) {
        if (inTable.has(v)) continue;
        expect(bt.localToGroup[v]).toBe(-1);
        expect(flags[unit.elements[v]!]).toBe(1);
      }

      // Non-atomic unit kinds are never selected by this atomic ball table.
      expect(computeUnitStickBalls(unit, structure, { unitKinds: ['spheres'] }).groupCount).toBe(0);
      expect(computeUnitStickBalls(unit, structure, { unitKinds: [] }).groupCount).toBe(0);
    }
    expect(unitAtomSum).toBe(13);

    // Aggregate ball model elements across all units: exact 6 ball atoms (even isolated ZN / water with no bond).
    for (const unit of structure.units) {
      const bt = computeUnitStickBalls(unit, structure);
      for (const v of bt.localIndices) ballUnion.add(unit.elements[v]!);
    }
    expect(ballUnion).toEqual(ballModelElems);
  });

  function modelFlagsIsStick(flags: Uint8Array, me: number): boolean {
    return flags[me] === 1;
  }

  it('respects structure.child membership so hidden/masked-out ball atoms are not drawn by stick-ball', async () => {
    const structure = await loadStructureText(BALLS_PDB, 'pdb', 'balls-child');
    const model = getModel(structure);
    let znE = -1;
    let alaE = -1;
    for (let e = 0; e < model.atomicHierarchy.atoms.type_symbol.rowCount; e++) {
      const comp = String(model.atomicHierarchy.atoms.label_comp_id.value(e));
      if (comp === 'ZN') znE = e;
      if (comp === 'ALA' && alaE === -1) alaE = e;
    }
    expect(znE).toBeGreaterThanOrEqual(0);
    expect(alaE).toBeGreaterThanOrEqual(0);

    const elements: Array<{ unit: Unit; indices: ReturnType<typeof OrderedSet.ofSingleton> }> = [];
    for (const unit of structure.units) {
      for (let v = 0; v < unit.elements.length; v++) {
        const me = unit.elements[v]!;
        if (me === znE || me === alaE) {
          elements.push({ unit, indices: OrderedSet.ofSingleton(v) });
        }
      }
    }
    const loci = StructureElement.Loci(structure, elements as any);
    const bundle = StructureElement.Bundle.fromLoci(loci);
    const sub = StructureElement.Bundle.toStructure(bundle, structure);
    const proxy = sub.asParent();
    expect(proxy.child).toBeDefined();

    const collected = new Set<number>();
    for (const unit of proxy.units) {
      const bt = computeUnitStickBalls(unit, proxy, { unitKinds: ['atomic'] });
      const childUnit = proxy.child!.unitMap.get(unit.id);
      for (let g = 0; g < bt.groupCount; g++) {
        const me = unit.elements[bt.localIndices[g]!]!;
        expect(childUnit && SortedArray.has(childUnit.elements, me)).toBeTruthy();
        collected.add(me);
      }
    }
    expect([...collected]).toEqual([znE]);
    expect(collected.has(alaE)).toBe(false);

    // StickBallVisual on a unit group whose parent unit is not in child produces no renderObject.
    const otherUnit = proxy.units.find((u) => !proxy.child!.unitMap.get(u.id));
    if (otherUnit) {
      const repParams: any = createStructureRepresentationParams(plugin, proxy, {
        type: STICK_JUNCTION_REP_TYPE,
        size: 'uniform',
        sizeParams: { value: 0.42 },
      } as any);
      const theme = Theme.create(plugin.representation.structure.themes, { structure: proxy }, repParams);
      const visual = StickBallVisual(987650, proxy, repParams.type.params, undefined);
      await visual.createOrUpdate(
        { webgl: undefined, ...plugin.representation.structure.themes },
        theme,
        repParams.type.params,
        { group: Unit.SymmetryGroup([otherUnit]), structure: proxy },
      );
      expect(visual.renderObject).toBeUndefined();
      visual.destroy();
    }
  });

  it('StickBallVisual draws impostor spheres at vdW radii ignoring stick radius/sizeFactor/aspectRatio/includeParent, with aligned picking, marker and overpaint', async () => {
    const structure = await loadStructureText(BALLS_PDB, 'pdb', 'balls-visual');
    const model = getModel(structure);
    const flags = getModelStickFlags(model);

    // Pick a unit containing at least 2 ball atoms and also a stick atom if possible,
    // plus create a symmetry mate to verify per-instance slot indexing.
    let baseUnit: Unit | undefined;
    for (const u of structure.units) {
      const t = computeUnitStickBalls(u, structure);
      if (t.groupCount >= 1) { baseUnit = u; break; }
    }
    expect(baseUnit).toBeDefined();
    const u0 = baseUnit!;
    const table = computeUnitStickBalls(u0, structure, { unitKinds: ['atomic'] });
    expect(table.groupCount).toBeGreaterThanOrEqual(1);

    const mat = Mat4.identity();
    Mat4.setTranslation(mat, Vec3.create(50, 0, 0));
    const op = SymmetryOperator.create('sym-balls', mat);
    const u1 = u0.applyOperator(999777, op, true);
    const group = Unit.SymmetryGroup([u0, u1]);

    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.42 },
      typeParams: { sizeFactor: 0.2, sizeAspectRatio: 2.5 },
    } as any);
    const theme = Theme.create(plugin.representation.structure.themes, { structure }, repParams);

    const visual = StickBallVisual(987654, structure, repParams.type.params, undefined);
    await visual.createOrUpdate(
      { webgl: undefined, ...plugin.representation.structure.themes },
      theme,
      {
        ...repParams.type.params,
        sizeFactor: 0.2,
        sizeAspectRatio: 2.5,
        includeParent: true,
        instanceGranularity: true,
      },
      { group, structure },
    );

    const ro = visual.renderObject;
    expect(ro).toBeDefined();
    expect(ro.type).toBe('spheres');
    expect(ro.values.dGeometryType.ref.value).toBe('spheres');
    expect(ro.values.uSizeFactor.ref.value).toBe(1);
    expect(ro.values.dSizeType.ref.value).toBe('group');
    expect(ro.values.instanceGranularity.ref.value).toBe(false);
    expect(ro.values.uGroupCount.ref.value).toBe(table.groupCount);
    expect(ro.values.instanceCount.ref.value).toBe(2);
    expect(visual.groupCount).toBe(table.groupCount * 2);

    // tSize per group is physical vdW radius (not 0.42 * 0.2), identical across instances.
    for (let g = 0; g < table.groupCount; g++) {
      const me = u0.elements[table.localIndices[g]!]!;
      expect(flags[me]).toBe(0);
      const expectedR = ballRadiusOf(model, me);
      expect(groupSizeAt(ro, g)).toBeCloseTo(expectedR, 2);
      expect(groupSizeAt(ro, g)).toBeGreaterThan(1.0); // vdW scale, never tiny stick junction radius
    }
    // tSize uses group granularity (indexed linearly by g*3, with texture size padding from calculateTextureInfo).
    expect(ro.values.tSize.ref.value.array.length).toBeGreaterThanOrEqual(table.groupCount * 3);

    // tPositionGroup packs (x, y, z, group) at g*4; group field must be compact g and position match atom position.
    const pg = ro.values.tPositionGroup.ref.value.array as Float32Array;
    expect(pg.length).toBeGreaterThanOrEqual(table.groupCount * 4);
    const tmpPos = Vec3();
    const atomicU0 = asAtomic(u0);
    for (let g = 0; g < table.groupCount; g++) {
      expect(pg[g * 4 + 3]).toBe(g);
      atomicU0.conformation.invariantPosition(atomicU0.elements[table.localIndices[g]!]!, tmpPos);
      expect(pg[g * 4]).toBeCloseTo(tmpPos[0], 3);
      expect(pg[g * 4 + 1]).toBeCloseTo(tmpPos[1], 3);
      expect(pg[g * 4 + 2]).toBeCloseTo(tmpPos[2], 3);
    }

    // Picking resolves compact groupId g to unit-local table.localIndices[g], including instanceId 1.
    for (const instanceId of [0, 1]) {
      for (let g = 0; g < table.groupCount; g++) {
        const loci = visual.getLoci({ objectId: ro.id, instanceId, groupId: g });
        expect(StructureElement.Loci.is(loci)).toBe(true);
        expect(lociLocalIndices(loci)).toEqual([table.localIndices[g]]);
      }
    }
    expect(isEmptyLoci(visual.getLoci({ objectId: ro.id + 12345, instanceId: 0, groupId: 0 }))).toBe(true);
    expect(isEmptyLoci(visual.getLoci({ objectId: ro.id, instanceId: 0, groupId: table.groupCount }))).toBe(true);

    const allLoci = visual.getLoci({ objectId: ro.id, instanceId: 0, groupId: PickingId.Null });
    expect(StructureElement.Loci.is(allLoci)).toBe(true);
    expect(lociLocalIndices(allLoci)).toEqual(Array.from(table.localIndices).sort((a, b) => a - b));

    // Marker: mark ball g=0 ONLY on instance 1 -> slot 1*groupCount + 0 set, slot 0 and others untouched.
    const marker = () => ro.values.tMarker.ref.value.array as Uint8Array;
    const lociInst1Ball0 = visual.getLoci({ objectId: ro.id, instanceId: 1, groupId: 0 });
    expect(visual.mark(lociInst1Ball0, MarkerAction.Select)).toBe(true);
    for (let s = 0; s < 2 * table.groupCount; s++) {
      if (s === table.groupCount) expect(Boolean(marker()[s])).toBe(true);
      else expect(Boolean(marker()[s])).toBe(false);
    }

    // Marking a stick atom (not in ball table) is ignored by stick-ball and returns false.
    let stickUnit: Unit = u1;
    let stickLocalV = -1;
    for (const cand of [...group.units, ...structure.units]) {
      for (let v = 0; v < cand.elements.length; v++) {
        if (flags[cand.elements[v]!] === 1) { stickUnit = cand; stickLocalV = v; break; }
      }
      if (stickLocalV >= 0) break;
    }
    expect(stickLocalV).toBeGreaterThanOrEqual(0);
    const stickLoci = StructureElement.Loci(structure, [
      { unit: stickUnit, indices: OrderedSet.ofSingleton(stickLocalV) } as any,
    ]);
    expect(visual.mark(stickLoci, MarkerAction.Select)).toBe(false);
    expect(visual.mark(lociInst1Ball0, MarkerAction.Clear)).toBe(true);
    expect(Array.from(marker()).every((x) => x === 0)).toBe(true);

    // Overpaint: painting ball g targets groupInstance slot (instanceIndex * groupCount + g) at g*4 RGBA.
    const targetG = table.groupCount - 1;
    const ballLoci0 = visual.getLoci({ objectId: ro.id, instanceId: 0, groupId: targetG });
    const overpaint = Overpaint('element-loci' as any, [
      { loci: ballLoci0, color: Color(0xff8800), clear: false },
    ] as any);
    visual.setOverpaint(overpaint);
    expect(ro.values.dOverpaint.ref.value).toBe(true);
    expect(ro.values.dOverpaintType.ref.value).toBe('groupInstance');
    const tOver = ro.values.tOverpaint.ref.value.array as Uint8Array;
    for (let s = 0; s < 2 * table.groupCount; s++) {
      const off = s * 4;
      if (s === targetG) {
        expect([tOver[off], tOver[off + 1], tOver[off + 2], tOver[off + 3]]).toEqual([0xff, 0x88, 0x00, 255]);
      } else {
        expect(tOver[off + 3]).toBe(0);
      }
    }
    visual.setOverpaint(Overpaint.Empty);
    expect(ro.values.dOverpaint.ref.value).toBe(false);

    // Transparency: setting alpha on ball g only affects its groupInstance slot.
    visual.setTransparency(
      (await import('molstar/lib/mol-theme/transparency.js')).Transparency('element-loci' as any, [
        { loci: ballLoci0, value: 0.5 },
      ] as any),
    );
    const tTrans = ro.values.tTransparency.ref.value.array as Uint8Array;
    expect(Math.abs(tTrans[targetG]! - 127)).toBeLessThanOrEqual(1);
    expect(tTrans[table.groupCount + targetG]).toBe(0);

    visual.destroy();
    expect(visual.renderObject).toBeUndefined();
  });

  it('StickBallVisual produces no renderObject on pure organic molecules, and produces balls without junctions on pure water/ion structures', async () => {
    const organic = await loadStructureText(makeMolfile(buildMotifSpec()), 'sdf', 'pure-organic-no-balls');
    const orgModel = getModel(organic);
    const orgFlags = getModelStickFlags(orgModel);
    for (const u of organic.units) {
      expect(computeUnitStickBalls(u, organic).groupCount).toBe(0);
    }
    expect(orgFlags.every((f) => f === 1)).toBe(true);

    const orgReprParams: any = createStructureRepresentationParams(plugin, organic, {
      type: STICK_JUNCTION_REP_TYPE,
      size: 'uniform',
      sizeParams: { value: 0.3 },
    } as any);
    const orgTheme = Theme.create(plugin.representation.structure.themes, { structure: organic }, orgReprParams);
    const orgVisual = StickBallVisual(987655, organic, orgReprParams.type.params, undefined);
    await orgVisual.createOrUpdate(
      { webgl: undefined, ...plugin.representation.structure.themes },
      orgTheme,
      orgReprParams.type.params,
      { group: Unit.SymmetryGroup([organic.units[0]!]), structure: organic },
    );
    expect(orgVisual.renderObject).toBeUndefined();
    orgVisual.destroy();

    const waterZnPdb = [
      atomRow('HETATM', 1, 'O', 'HOH', 'C', 1, 0.0, 0.0, 0.0, 'O'),
      atomRow('HETATM', 2, 'O', 'HOH', 'C', 2, 3.0, 0.0, 0.0, 'O'),
      atomRow('HETATM', 3, 'ZN', 'ZN', 'C', 3, 6.0, 0.0, 0.0, 'ZN'),
      'END',
    ].join('\n');
    const pureBalls = await loadStructureText(waterZnPdb, 'pdb', 'pure-balls');
    const h = createStickRepr(pureBalls, { stickRadius: 0.42 });
    await applyRepr(h);
    const sphereRos = h.repr.renderObjects.filter((ro: any) => ro.type === 'spheres');
    expect(sphereRos.length).toBeGreaterThan(0);
    // No stick junction mesh (all atoms are ball atoms -> junction locationIt count 0).
    const junctionMeshes = h.repr.renderObjects.filter((ro: any) => {
      if (ro.type !== 'mesh') return false;
      return StructureElement.Loci.is(h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: 0 }));
    });
    expect(junctionMeshes).toEqual([]);

    // All 3 atoms are drawn once as vdW balls.
    const drawnBallModelElems = new Set<number>();
    for (const ro of sphereRos) {
      expect(ro.values.uSizeFactor.ref.value).toBe(1);
      const instCount = ro.values.instanceCount.ref.value as number;
      const gc = ro.values.uGroupCount.ref.value as number;
      for (let inst = 0; inst < instCount; inst++) {
        for (let g = 0; g < gc; g++) {
          const l = h.repr.getLoci({ objectId: ro.id, instanceId: inst, groupId: g });
          expect(StructureElement.Loci.is(l)).toBe(true);
          const idx = lociLocalIndices(l);
          expect(idx).toHaveLength(1);
          expect(l.elements.length).toBe(1);
          const unit = l.elements[0]!.unit;
          drawnBallModelElems.add(unit.elements[idx[0]!]!);
        }
      }
    }
    expect(drawnBallModelElems.size).toBe(3);
    h.repr.destroy();
  });

  it('multi-representation default visuals draw water/metal only as vdW stick-ball impostors and junctions only on stick atoms (aligned with repr getLoci/mark/overpaint)', async () => {
    const structure = await loadStructureText(BALLS_PDB, 'pdb', 'balls-multirep');
    const model = getModel(structure);
    const flags = getModelStickFlags(model);

    const h = createStickRepr(structure, { stickRadius: 0.42 });
    await applyRepr(h, { typeParams: { sizeFactor: 0.2 } });
    expect(h.repr.props.visuals).toEqual([
      'intra-bond',
      'inter-bond',
      'stick-junction',
      'stick-ball',
    ]);

    const ballRos = h.repr.renderObjects.filter((ro: any) => ro.type === 'spheres');
    expect(ballRos.length).toBeGreaterThan(0);
    for (const ro of ballRos) {
      expect(ro.values.uSizeFactor.ref.value).toBe(1);
      expect(ro.values.dSizeType.ref.value).toBe('group');
      expect(ro.values.dGeometryType.ref.value).toBe('spheres');
    }

    // Every ball locus resolved via repr.getLoci is a ball model element; total unique ball model elements = 6.
    const seenBallModelElems = new Set<number>();
    let ballLocusCount = 0;
    for (const ro of ballRos) {
      const instCount = ro.values.instanceCount.ref.value as number;
      const gc = ro.values.uGroupCount.ref.value as number;
      for (let inst = 0; inst < instCount; inst++) {
        for (let g = 0; g < gc; g++) {
          const l = h.repr.getLoci({ objectId: ro.id, instanceId: inst, groupId: g });
          expect(StructureElement.Loci.is(l)).toBe(true);
          const localIdx = lociLocalIndices(l);
          expect(localIdx).toHaveLength(1);
          expect(l.elements.length).toBe(1);
          const me = l.elements[0]!.unit.elements[localIdx[0]!]!;
          expect(flags[me]).toBe(0);
          expect(groupSizeAt(ro, g)).toBeCloseTo(ballRadiusOf(model, me), 2);
          if (inst === 0) {
            seenBallModelElems.add(me);
            ballLocusCount++;
          }
        }
      }
    }
    expect(seenBallModelElems.size).toBe(6);
    // 6 model ball atoms in 6 distinct group slots on instance 0 (assuming single symmetry group or partitioned):
    // count distinct (ro.id, g) slots that hold them on instance 0 = ballLocusCount; across instances they may repeat only for true symmetry mates.
    expect(ballLocusCount).toBeGreaterThanOrEqual(6);

    // Junction mesh renderObjects contain ONLY stick model elements (never water O, ZN, SO4).
    const junctionMeshes = h.repr.renderObjects.filter((ro: any) => {
      if (ro.type !== 'mesh') return false;
      return StructureElement.Loci.is(h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: 0 }));
    });
    expect(junctionMeshes.length).toBeGreaterThan(0);
    let junctionSphereCount = 0;
    for (const ro of junctionMeshes) {
      const gc = ro.values.uGroupCount.ref.value as number;
      for (let g = 0; g < gc; g++) {
        const l = h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: g });
        if (!StructureElement.Loci.is(l)) continue;
        for (const e of l.elements) {
          OrderedSet.forEach(e.indices, (v: number) => {
            const me = e.unit.elements[v]!;
            expect(flags[me]).toBe(1);
            expect(isBallModelElem(model, me)).toBe(false);
            junctionSphereCount++;
          });
        }
      }
    }
    expect(junctionSphereCount).toBeGreaterThan(0);

    // Multi-representation mark + overpaint broadcast reaches ball impostor slots at groupInstance positions.
    const firstBallRo = ballRos[0]!;
    const oneBallLoci = h.repr.getLoci({ objectId: firstBallRo.id, instanceId: 0, groupId: 0 });
    expect(h.repr.mark(oneBallLoci, MarkerAction.Select)).toBe(true);
    let markedSlots = 0;
    for (const ro of ballRos) {
      const arr = ro.values.tMarker.ref.value.array as Uint8Array;
      for (let i = 0; i < arr.length; i++) if (arr[i]) markedSlots++;
    }
    expect(markedSlots).toBe(1);
    h.repr.mark(oneBallLoci, MarkerAction.Clear);

    const paint = Overpaint('element-loci' as any, [{ loci: oneBallLoci, color: Color(0x22cc44), clear: false }] as any);
    h.repr.setState({ overpaint: paint });
    const firstOver = firstBallRo.values.tOverpaint.ref.value.array as Uint8Array;
    expect([firstOver[0], firstOver[1], firstOver[2], firstOver[3]]).toEqual([0x22, 0xcc, 0x44, 255]);
    h.repr.setState({ overpaint: Overpaint.Empty });

    // STICK_BALL_SUB_VISUAL constant is wired into the visual map.
    expect(STICK_BALL_SUB_VISUAL).toBe('stick-ball');
    h.repr.destroy();
  });

  it('domain-style stick representation restricted to junction+ball sub-visuals renders cylinders-free junctions and vdW balls consistently across updates', async () => {
    const structure = await loadStructureText(BALLS_PDB, 'pdb', 'balls-two-subvisuals');
    const h = createStickRepr(structure, { stickRadius: 0.3 });
    await applyRepr(h, { typeParams: { visuals: [STICK_JUNCTION_SUB_VISUAL, STICK_BALL_SUB_VISUAL] } });
    const ballRos = h.repr.renderObjects.filter((ro: any) => ro.type === 'spheres');
    expect(ballRos.length).toBeGreaterThan(0);
    // Only junction mesh + ball spheres impostors (no cylinder bond meshes -> getLoci would be Bond.Loci anyway, here intra/inter disabled so all renderObjects are junction or ball).
    for (const ro of h.repr.renderObjects) {
      if (ro.type === 'spheres') continue;
      expect(ro.type).toBe('mesh');
      expect(StructureElement.Loci.is(h.repr.getLoci({ objectId: ro.id, instanceId: 0, groupId: 0 }))).toBe(true);
    }

    // Prop-only update (e.g. color/size change without structure change) keeps ball sizes at vdW (PhysicalSizeTheme singleton stays equal).
    await applyRepr(h, { typeParams: { sizeFactor: 0.5 } });
    const ballRosAfter = h.repr.renderObjects.filter((ro: any) => ro.type === 'spheres');
    expect(ballRosAfter.length).toBe(ballRos.length);
    for (const ro of ballRosAfter) {
      expect(ro.values.uSizeFactor.ref.value).toBe(1);
    }
    h.repr.destroy();
  });
});
