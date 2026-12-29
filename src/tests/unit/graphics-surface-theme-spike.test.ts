/**
 * PR-E0 headless spike tests for issue #22 E3 (Hydrophobicity per-residue) and
 * E4 (continuous electrostatic potential trilinearly sampled at surface mesh
 * vertex positions) — consolidated onto the single canonical `.dx` path
 * (`parseDxGrid` + `sampleTrilinear` / `createPreparedGridSampler`).
 *
 * Node environment, no WebGL/DOM required: uses a headless `PluginContext`, a
 * real `Structure` parsed from `tests/e2e/fixtures/1hsg.pdb`, real `Mesh`
 * geometry and Mol*'s own `createColors` color-texture packing, plus real
 * `ThemeRegistry` and `createStructureRepresentationParams` state params.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { PluginContext } from 'molstar/lib/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js';
import { ColorTheme } from 'molstar/lib/mol-theme/color.js';
import type { ThemeDataContext, ThemeProvider } from 'molstar/lib/mol-theme/theme.js';
import { createColors } from 'molstar/lib/mol-geo/geometry/color-data.js';
import { Mesh } from 'molstar/lib/mol-geo/geometry/mesh/mesh.js';
import { isPositionLocation } from 'molstar/lib/mol-geo/util/location-iterator.js';
import type { Location } from 'molstar/lib/mol-model/location.js';
import { ElementIterator } from 'molstar/lib/mol-repr/structure/visual/util/element.js';
import { StructureElement, StructureProperties, type Structure } from 'molstar/lib/mol-model/structure.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import { ParamDefinition as PD } from 'molstar/lib/mol-util/param-definition.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { Mat4, Tensor, Vec3 } from 'molstar/lib/mol-math/linear-algebra.js';
import { ValueCell } from 'molstar/lib/mol-util/value-cell.js';
import { parseDx } from 'molstar/lib/mol-io/reader/dx/parser.js';

import {
  BOHR_TO_ANGSTROM,
  parseDxGrid,
  sampleTrilinear,
  type ElectrostaticGridV1,
} from '../../domain/electrostatics';
import { createPreparedGridSampler, type PreparedGridSampler } from '../../graphics/electrostatics/sampling';
import {
  directionToMolstarLightAngles,
  molstarLightAnglesToDirection,
} from '../../graphics/lightDirection';

/** Map any non-null object with Color hex -> normalized [r,g,b] in 0..255 bytes. */
function rgbBytes(color: Color): number[] {
  return Color.toArray(color, [], 0);
}

/** Piecewise diverging colormap from blue (min) -> white (0) -> red (max), clamped. */
function divergingColor(value: number | undefined, min: number, max: number, fallback = Color(0x808080)): Color {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const clamped = Math.max(min, Math.min(max, value));
  if (clamped < 0) {
    const t = (clamped - min) / (0 - min); // 0 at min -> 1 at 0
    const r = Math.round(255 * t);
    const g = Math.round(255 * t);
    return Color.fromNormalizedRgb(r / 255, g / 255, 1);
  }
  const t = max > 0 ? clamped / max : 0;
  const gb = Math.round(255 * (1 - t));
  return Color.fromNormalizedRgb(1, gb / 255, gb / 255);
}

/** Canonical field sample returning undefined outside node extents (never fabricated). */
function sampleField(sampler: PreparedGridSampler, p: ArrayLike<number>): number | undefined {
  const v = sampler.sample(p[0], p[1], p[2]);
  return Number.isFinite(v) ? v : undefined;
}

function makeLinearFieldDx(overrides?: { origin?: [number, number, number]; deltas?: string[]; extraHeader?: string[] }): { grid: ElectrostaticGridV1; text: string } {
  const nx = 5, ny = 4, nz = 6;
  const origin: [number, number, number] = overrides?.origin ?? [10, -5, 2];
  const spacing: [number, number, number] = [0.5, 0.4, 0.6];
  const deltas = overrides?.deltas ?? ['0.5 0 0', '0 0.4 0', '0 0 0.6'];
  const f = (x: number, y: number, z: number) => 0.8 * x - 0.5 * y + 1.3 * z + 2.0;
  const vals: string[] = [];
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      for (let k = 0; k < nz; k++) {
        const x = origin[0] + i * spacing[0];
        const y = origin[1] + j * spacing[1];
        const z = origin[2] + k * spacing[2];
        vals.push(f(x, y, z).toFixed(6));
      }
    }
  }
  const text = [
    '# synthetic OpenDX potential (APBS thermal kT/e units)',
    `object 1 class gridpositions counts ${nx} ${ny} ${nz}`,
    `origin ${origin.join(' ')}`,
    ...deltas.map((d) => `delta ${d}`),
    `object 2 class gridconnections counts ${nx} ${ny} ${nz}`,
    `object 3 class array type float rank 0 items ${nx * ny * nz} data follows`,
    ...(overrides?.extraHeader ?? []),
    vals.join('\n'),
    'attribute "units" string "kT/e"',
    'attribute "dep" string "positions"',
    'object 4 class field',
  ].join('\n');
  const grid = parseDxGrid(text, { lengthUnits: 'angstrom', solverVersion: 'spike' });
  return { grid, text };
}

describe('lightDirection helpers (Mol* renderer.light spherical convention)', () => {
  it('matches Vec3.directionFromSpherical and round-trips angles <-> vector', () => {
    const cases = [
      { inclination: 150, azimuth: 320 },
      { inclination: 90, azimuth: 0 },
      { inclination: 90, azimuth: 90 },
      { inclination: 0, azimuth: 0 },
      { inclination: 180, azimuth: 210 },
      { inclination: 45.5, azimuth: 12.25 },
    ];
    for (const c of cases) {
      const dir = molstarLightAnglesToDirection(c);
      const expected = Vec3.directionFromSpherical(Vec3(), (c.inclination * Math.PI) / 180, (c.azimuth * Math.PI) / 180, 1);
      expect(dir[0]).toBeCloseTo(expected[0], 12);
      expect(dir[1]).toBeCloseTo(expected[1], 12);
      expect(dir[2]).toBeCloseTo(expected[2], 12);
      expect(Math.hypot(...dir)).toBeCloseTo(1, 12);
      if (c.inclination !== 0 && c.inclination !== 180) {
        const back = directionToMolstarLightAngles(dir);
        expect(back.inclination).toBeCloseTo(c.inclination, 8);
        expect(back.azimuth).toBeCloseTo(c.azimuth % 360, 8);
      }
    }
    // Direction TO light from Mol* default (150, 320) equals documented spherical formula.
    const defDir = molstarLightAnglesToDirection({ inclination: 150, azimuth: 320 });
    expect(defDir[2]).toBeCloseTo(Math.cos((150 * Math.PI) / 180), 12);
    expect(() => directionToMolstarLightAngles([0, 0, 0])).toThrow(/non-zero/);
  });
});

describe('Canonical OpenDX parser + trilinear sampler (single E4 spatial field path)', () => {
  it('samples an asymmetric non-cubic grid exactly for linear fields and z-fastest indices', async () => {
    const { grid, text } = makeLinearFieldDx();
    expect(grid.dimensions).toEqual([5, 4, 6]);
    expect(grid.spacing).toEqual([0.5, 0.4, 0.6]);
    expect(grid.origin).toEqual([10, -5, 2]);
    expect(grid.units).toBe('kT/e');

    const sampler = createPreparedGridSampler(grid);
    // Exact at all 8 corners of a voxel, and at interior non-grid-aligned points (linear field is exact under trilinear).
    const probes: [number, number, number][] = [
      [10, -5, 2], // grid origin (index 0,0,0)
      [10 + 4 * 0.5, -5 + 3 * 0.4, 2 + 5 * 0.6], // max corner (nx-1, ny-1, nz-1)
      [10 + 1.37 * 0.5, -5 + 2.23 * 0.4, 2 + 3.71 * 0.6],
      [10 + 3.99 * 0.5, -5 + 0.02 * 0.4, 2 + 4.999 * 0.6],
    ];
    const expected = (p: [number, number, number]) => 0.8 * p[0] - 0.5 * p[1] + 1.3 * p[2] + 2.0;
    for (const p of probes) {
      expect(sampleTrilinear(grid, p[0], p[1], p[2], { outside: 'reject' })).toBeCloseTo(expected(p), 5);
      expect(sampler.sampleClamped(p[0], p[1], p[2])).toBeCloseTo(expected(p), 5);
    }

    // Out-of-bounds handling: reject throws, clamp clamps, prepared sampler.sample returns NaN (never invented).
    expect(() => sampleTrilinear(grid, -10, -10, -10)).toThrow(/outside grid bounds/);
    expect(sampleTrilinear(grid, -10, -10, -10, { outside: 'clamp' })).toBeCloseTo(expected([10, -5, 2]), 5);
    expect(sampler.sample(0, 0, 0)).toBeNaN();
    expect(sampler.sampleClamped(-10, -10, -10)).toBeCloseTo(expected([10, -5, 2]), 5);

    // Cross-check linear index layout and values against Mol* own parseDx + Tensor.Space.
    const parsed = await parseDx(text, 'synthetic').run();
    if (parsed.isError) throw new Error(`Mol* parseDx failed: ${parsed.message}`);
    const space = Tensor.Space(parsed.result.header.dim, [0, 1, 2], Float64Array);
    for (const [i, j, k] of [[0, 0, 0], [2, 1, 3], [4, 3, 5]]) {
      expect(space.get(parsed.result.values as unknown as Parameters<typeof space.get>[0], i, j, k)).toBeCloseTo(
        grid.values[i * (grid.dimensions[1] * grid.dimensions[2]) + j * grid.dimensions[2] + k]!,
        4,
      );
    }
    expect(parsed.result.header.h[0]).toBeCloseTo(0.5, 6);
    expect(parsed.result.header.h[1]).toBeCloseTo(0.4, 6);
    expect(parsed.result.header.h[2]).toBeCloseTo(0.6, 6);

    // Units label normalization and Bohr length conversion to Angstrom.
    expect(parseDxGrid(text.replace('attribute "units" string "kT/e"', 'attribute "units" string "e/kT"')).units).toBe('kT/e');
    const bohr = parseDxGrid(text, { lengthUnits: 'bohr' });
    expect(bohr.origin[0]).toBeCloseTo(10 * BOHR_TO_ANGSTROM, 12);
    expect(bohr.spacing[2]).toBeCloseTo(0.6 * BOHR_TO_ANGSTROM, 12);
    expect(bohr.values).toEqual(grid.values);
  });

  it('rejects non-axis-aligned delta basis, mismatched item counts and unsupported units', () => {
    const { text } = makeLinearFieldDx();
    expect(() =>
      makeLinearFieldDx({ deltas: ['1 0.1 0', '0 1 0', '0 0 1'] }),
    ).toThrow(/non-axis-aligned/);
    expect(() => parseDxGrid(text.replace(/items 120/, 'items 121'))).toThrow(/items|data array/i);
    expect(() =>
      parseDxGrid(text.replace('attribute "units" string "kT/e"', 'attribute "units" string "mV"')),
    ).toThrow(/unsupported OpenDX units/);
    expect(() => parseDxGrid(text.replace('delta 0.5 0 0', 'delta -0.5 0 0'))).toThrow(/spacing/i);
  });
});

describe('Surface coloring extension point: Mol* ColorTheme.Provider (headless, real Structure + Mesh)', () => {
  let plugin: PluginContext | undefined;
  let structure: Structure;

  afterAll(() => {
    plugin?.dispose();
  });

  async function ensureStructure(): Promise<PluginContext> {
    if (!plugin) {
      const p = new PluginContext(DefaultPluginSpec());
      await p.init();
      plugin = p;
      const pdbText = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
      const rawData = await p.builders.data.rawData({ data: pdbText, label: '1hsg' });
      const traj = await p.builders.structure.parseTrajectory(rawData, 'pdb');
      const model = await p.builders.structure.createModel(traj);
      const sel = await p.builders.structure.createStructure(model);
      structure = sel.obj!.data as Structure;
    }
    return plugin;
  }

  it('maps per-vertex PositionLocation.position through trilinear field -> exact tColor RGB bytes (granularity vertex)', () => {
    const { grid } = makeLinearFieldDx();
    const sampler = createPreparedGridSampler(grid);
    // Grid physical extent: x in [10, 12], y in [-5, -3.8], z in [2, 5].
    // Pick 6 non-grid-aligned vertex positions inside grid + 2 outside grid.
    const positions: [number, number, number][] = [
      [10.23, -4.87, 2.41],
      [11.11, -4.02, 4.93],
      [10.75, -4.55, 3.17],
      [10.01, -3.81, 2.03],
      [11.99, -3.79, 4.99],
      [10.44, -4.33, 3.61],
      [9.0, -4.5, 3.0], // outside x
      [11.0, -4.5, 6.2], // outside z
    ];
    const n = positions.length;
    const verts = new Float32Array(positions.flat());
    const normals = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) normals[i * 3 + 2] = 1;
    const indices = new Uint32Array((n - 2) * 3);
    const groups = new Float32Array(n).fill(0);
    const mesh = Mesh.create(verts, indices, normals, groups, n, 0);

    const theme: ColorTheme<any> = {
      factory: () => theme,
      props: {},
      granularity: 'vertex',
      preferSmoothing: false,
      color: (location: Location) => {
        if (!isPositionLocation(location)) return Color(0x111111);
        const val = sampleField(sampler, location.position);
        return divergingColor(val, -5, 15, Color(0x7f7f7f));
      },
    };

    // Instance transform deliberately non-identity: for granularity 'vertex', createVertexColor
    // calls positionIt.voidInstances() so location.position is raw local mesh vertex coordinates.
    const instanceMat = Mat4.fromTranslation(Mat4(), Vec3.create(100, 200, 300));
    const posIt = Mesh.Utils.createPositionIterator(mesh, {
      aTransform: ValueCell.create(instanceMat),
      instanceCount: ValueCell.create(2),
    } as any);
    const colorData = createColors(posIt, posIt, theme);
    const tex = colorData.tColor.ref.value;
    expect(colorData.dColorType.ref.value).toBe('vertex');
    expect(tex.array.length).toBeGreaterThanOrEqual(n * 3);
    expect(colorData.uColorTexDim.ref.value[0]).toBe(tex.width);

    for (let i = 0; i < n; i++) {
      const val = sampleField(sampler, positions[i]!);
      const expectedRgb = rgbBytes(divergingColor(val, -5, 15, Color(0x7f7f7f)));
      const actualRgb = Array.from(tex.array.subarray(i * 3, i * 3 + 3));
      expect(actualRgb).toEqual(expectedRgb);
    }
    // Explicitly confirm the out-of-bounds fallback was actually hit for the last 2 vertices.
    expect(Array.from(tex.array.subarray(6 * 3, 6 * 3 + 3))).toEqual([127, 127, 127]);
    expect(Array.from(tex.array.subarray(7 * 3, 7 * 3 + 3))).toEqual([127, 127, 127]);
  });

  it('granularity vertexInstance applies instance matrix to sampled positions (symmetry/assembly caveat)', () => {
    const { grid } = makeLinearFieldDx();
    const sampler = createPreparedGridSampler(grid);
    // 2 local vertices; instance 0 identity, instance 1 translated into the grid box.
    const localVerts = new Float32Array([
      10.5, -4.5, 3.5,
      11.5, -4.2, 4.1,
    ]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1]);
    const mesh = Mesh.create(localVerts, new Uint32Array([0, 1, 0]), normals, new Float32Array([0, 0]), 2, 1);
    const theme: ColorTheme<any> = {
      factory: () => theme,
      props: {},
      granularity: 'vertexInstance',
      preferSmoothing: false,
      color: (loc: Location) => {
        if (!isPositionLocation(loc)) return Color(0x000000);
        return divergingColor(sampleField(sampler, loc.position), -5, 15, Color(0x7f7f7f));
      },
    };
    // Mesh.createPositionIterator reads aTransform with stride 16 (Mat4 array).
    const mats = new Float32Array(32);
    Mat4.toArray(Mat4.identity(), mats, 0);
    const instMat = Mat4.fromTranslation(Mat4(), Vec3.create(5, 0, 0)); // shifts x +5 so both vertices go out of bounds
    Mat4.toArray(instMat, mats, 16);
    const posIt = Mesh.Utils.createPositionIterator(mesh, {
      aTransform: ValueCell.create(mats),
      instanceCount: ValueCell.create(2),
    } as any);
    const cd = createColors(posIt, posIt, theme);
    const arr = cd.tColor.ref.value.array;
    // Instance 0 (identity) inside grid -> not fallback; instance 1 (shifted +5) outside grid -> fallback.
    expect(Array.from(arr.subarray(0, 3))).not.toEqual([127, 127, 127]);
    expect(Array.from(arr.subarray(3, 6))).not.toEqual([127, 127, 127]);
    expect(Array.from(arr.subarray(6, 9))).toEqual([127, 127, 127]);
    expect(Array.from(arr.subarray(9, 12))).toEqual([127, 127, 127]);
  });

  it('registers a vertex ColorTheme.Provider in ThemeRegistry, creates StructureRepresentation3D params with JSON-safe props and smoothColors off', async () => {
    const p = await ensureStructure();
    const { grid } = makeLinearFieldDx();
    const sampler = createPreparedGridSampler(grid);
    const grids = new Map<string, PreparedGridSampler>([['test-field-sha256', sampler]]);
    const params = {
      fieldKey: PD.Text('test-field-sha256'),
      domain: PD.Interval([-5, 15] as [number, number]),
      fallbackColor: PD.Color(Color(0x7f7f7f)),
    };
    const factory = (ctx: ThemeDataContext, props: any): ColorTheme<any> => ({
      factory,
      props,
      granularity: 'vertex',
      preferSmoothing: false,
      legend: undefined,
      color: (loc: Location) => {
        if (!isPositionLocation(loc)) return props.fallbackColor;
        const g = grids.get(props.fieldKey);
        const v = g ? sampleField(g, loc.position) : undefined;
        return divergingColor(v, props.domain[0], props.domain[1], props.fallbackColor);
      },
    });
    const provider: ThemeProvider<ColorTheme<any>, typeof params> = {
      name: 'ms-electrostatics-spike',
      label: 'Electrostatics (spike)',
      category: ColorTheme.Category.Misc,
      factory,
      getParams: () => params,
      defaultValues: PD.getDefaultValues(params),
      isApplicable: (ctx) => !!ctx.structure && grids.size > 0,
    };

    const registry = p.representation.structure.themes.colorThemeRegistry;
    if (registry.has(provider)) registry.remove(provider);
    registry.add(provider);
    try {
      expect(registry.has(provider)).toBe(true);
      expect(registry.get('ms-electrostatics-spike')).toBe(provider);
      expect(provider.isApplicable({ structure })).toBe(true);
      expect(provider.isApplicable({})).toBe(false);

      const props = { fieldKey: 'test-field-sha256', domain: [-5, 15] as [number, number] };
      // Simulate how a representation param is stored in state: JSON serializable and round-trippable.
      const serialized = JSON.stringify(props);
      const theme = registry.create('ms-electrostatics-spike', { structure }, JSON.parse(serialized));
      expect(theme.granularity).toBe('vertex');
      const probePos: [number, number, number] = [10.31, -4.77, 2.88];
      const c = (theme as ColorTheme<any>).color({ kind: 'position-location', position: Vec3.fromArray(Vec3(), probePos, 0), normal: Vec3.fromArray(Vec3(), [0, 0, 1], 0) } as any, false);
      expect(rgbBytes(c)).toEqual(rgbBytes(divergingColor(sampleField(sampler, probePos), -5, 15)));

      // Representation params for molecular-surface with colorTheme + smoothColors off (avoid grid re-sampling).
      const repParams: any = createStructureRepresentationParams(p, structure, {
        type: 'molecular-surface',
        color: provider.name,
        colorParams: props,
        typeParams: { smoothColors: { name: 'off', params: {} }, resolution: 1.5 },
      } as any);
      expect(repParams.colorTheme.name).toBe('ms-electrostatics-spike');
      expect(repParams.colorTheme.params.fieldKey).toBe(props.fieldKey);
      expect(repParams.colorTheme.params.domain).toEqual(props.domain);
      expect(repParams.type.name).toBe('molecular-surface');
      expect(JSON.parse(JSON.stringify(repParams.colorTheme.params.fieldKey))).toBe(props.fieldKey);
      expect(repParams.type.params.smoothColors).toEqual({ name: 'off', params: {} });
    } finally {
      registry.remove(provider);
    }
  });

  it('maps per-residue Hydrophobicity via granularity group on StructureElement.Location with fallback for non-standard residues', async () => {
    await ensureStructure();
    // Small Kyte-Doolittle subset (E3 hydrophobicity table belongs in E3 domain data).
    const kd: Record<string, number> = {
      ILE: 4.5, VAL: 4.2, LEU: 3.8, PHE: 2.8, TRP: -0.9, MET: 1.9, ALA: 1.8, GLY: -0.4,
      PRO: -1.6, CYS: 2.5, TYR: -1.3, SER: -0.8, THR: -0.7, ASN: -3.5, GLN: -3.5, ASP: -3.5,
      GLU: -3.5, LYS: -3.9, ARG: -4.5, HIS: -3.2,
    };
    const FALLBACK = Color(0xb0b0b0);
    const theme: ColorTheme<any> = {
      factory: () => theme,
      props: {},
      granularity: 'group',
      preferSmoothing: false,
      color: (loc: Location) => {
        if (StructureElement.Location.is(loc)) {
          const compId = StructureProperties.residue.label_comp_id(loc);
          const v = kd[compId];
          if (v !== undefined) {
            // Map [-4.5, 4.5] to blue->white->red.
            const t = (v + 4.5) / 9;
            return Color.fromNormalizedRgb(t, 1 - Math.abs(0.5 - t) * 2, 1 - t);
          }
        }
        return FALLBACK;
      },
    };
    const locationIt = ElementIterator.fromStructure(structure);
    const cd = createColors(locationIt, locationIt, theme);
    expect(cd.dColorType.ref.value).toBe('group');
    const arr = cd.tColor.ref.value.array;

    // Independently iterate element locations and verify every written group color.
    const it = ElementIterator.fromStructure(structure);
    it.reset();
    let checkedStandard = 0;
    const seenResidueColors = new Map<string, number[]>();
    while (it.hasNext && !it.isNextNewInstance) {
      const { location, groupIndex } = it.move();
      const expectedRgb = rgbBytes(theme.color(location, false));
      const actualRgb = Array.from(arr.subarray(groupIndex * 3, groupIndex * 3 + 3));
      expect(actualRgb).toEqual(expectedRgb);
      if (StructureElement.Location.is(location)) {
        const comp = StructureProperties.residue.label_comp_id(location);
        if (kd[comp] !== undefined) {
          checkedStandard++;
          seenResidueColors.set(comp, actualRgb);
        }
      }
    }
    expect(checkedStandard).toBeGreaterThan(100);
    // ILE and ASP map to distinct colors (hydrophobic vs charged).
    expect(seenResidueColors.get('ILE')).not.toEqual(seenResidueColors.get('ASP'));
    // Distinct hydrophobic residues (ILE 4.5 vs VAL 4.2) produce distinct colors; identical comp ids share one color.
    expect(seenResidueColors.get('ILE')).not.toEqual(seenResidueColors.get('VAL'));
  });
});
