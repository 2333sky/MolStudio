/**
 * PR-E0 headless spike tests for issue #22 E3 (Hydrophobicity per-residue) and
 * E4 (continuous electrostatic potential trilinearly sampled at surface mesh
 * vertex positions).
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
  directionToMolstarLightAngles,
  molstarLightAnglesToDirection,
} from '../../graphics/lightDirection';
import {
  ktPerEToMilliVolts,
  parseOpenDx,
  sampleOpenDxGrid,
  type OpenDxGrid,
} from '../../graphics/openDx';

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

function makeLinearFieldDx(): { grid: OpenDxGrid; text: string } {
  const nx = 5, ny = 4, nz = 6;
  const origin: [number, number, number] = [10, -5, 2];
  const deltas: [[number, number, number], [number, number, number], [number, number, number]] = [
    [0.5, 0, 0],
    [0, 0.4, 0],
    [0, 0, 0.6],
  ];
  const f = (x: number, y: number, z: number) => 0.8 * x - 0.5 * y + 1.3 * z + 2.0;
  const vals: string[] = [];
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      for (let k = 0; k < nz; k++) {
        const x = origin[0] + i * deltas[0][0];
        const y = origin[1] + j * deltas[1][1];
        const z = origin[2] + k * deltas[2][2];
        vals.push(f(x, y, z).toFixed(6));
      }
    }
  }
  const text = [
    '# synthetic OpenDX potential (unit kT/e noted in comment only)',
    `object 1 class gridpositions counts ${nx} ${ny} ${nz}`,
    `origin ${origin.join(' ')}`,
    `delta ${deltas[0].join(' ')}`,
    `delta ${deltas[1].join(' ')}`,
    `delta ${deltas[2].join(' ')}`,
    `object 2 class gridconnections counts ${nx} ${ny} ${nz}`,
    `object 3 class array type float rank 0 items ${nx * ny * nz} data follows`,
    vals.join('\n'),
    'attribute "dep" string "positions"',
    'object 4 class field',
  ].join('\n');
  return { grid: parseOpenDx(text, { unit: 'kT/e', temperatureK: 298.15 }), text };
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

describe('OpenDX parser + trilinear sampler (E4 spatial field)', () => {
  it('samples an asymmetric non-cubic grid exactly for linear fields and z-fastest indices', async () => {
    const { grid, text } = makeLinearFieldDx();
    expect(grid.nx).toBe(5);
    expect(grid.ny).toBe(4);
    expect(grid.nz).toBe(6);
    expect(grid.unit).toBe('kT/e');
    expect(grid.axisAligned).toBe(true);

    // Exact at all 8 corners of a voxel, and at interior non-grid-aligned points (linear field is exact under trilinear).
    const probes: [number, number, number][] = [
      [10, -5, 2], // grid origin (index 0,0,0)
      [10 + 4 * 0.5, -5 + 3 * 0.4, 2 + 5 * 0.6], // max corner (nx-1, ny-1, nz-1)
      [10 + 1.37 * 0.5, -5 + 2.23 * 0.4, 2 + 3.71 * 0.6],
      [10 + 3.99 * 0.5, -5 + 0.02 * 0.4, 2 + 4.999 * 0.6],
    ];
    const expected = (p: [number, number, number]) => 0.8 * p[0] - 0.5 * p[1] + 1.3 * p[2] + 2.0;
    for (const p of probes) {
      expect(sampleOpenDxGrid(grid, p)).toBeCloseTo(expected(p), 5);
    }

    // Out-of-bounds handling: undefined by default, clamped with clampToBounds.
    expect(sampleOpenDxGrid(grid, [0, 0, 0])).toBeUndefined();
    expect(sampleOpenDxGrid(grid, [0, 0, 0], { clampToBounds: true })).toBeCloseTo(expected([10, -3.8, 2]), 5);

    // Cross-check linear index layout and values against Mol* own parseDx + Tensor.Space.
    const parsed = await parseDx(text, 'synthetic').run();
    if (parsed.isError) throw new Error(`Mol* parseDx failed: ${parsed.message}`);
    const space = Tensor.Space(parsed.result.header.dim, [0, 1, 2], Float64Array);
    // Mol* parseDx also reads z-fastest order; verify tensor get(i, j, k) matches our linear index.
    for (const [i, j, k] of [[0, 0, 0], [2, 1, 3], [4, 3, 5]]) {
      expect(space.get(parsed.result.values as unknown as Parameters<typeof space.get>[0], i, j, k)).toBeCloseTo(
        grid.values[i * (grid.ny * grid.nz) + j * grid.nz + k],
        4,
      );
    }
    // Mol* header.h / min are diagonal extraction from deltas (basis offset verified separately).
    expect(parsed.result.header.h[0]).toBeCloseTo(0.5, 6);
    expect(parsed.result.header.h[1]).toBeCloseTo(0.4, 6);
    expect(parsed.result.header.h[2]).toBeCloseTo(0.6, 6);

    // Unit conversion helper (kT/e -> mV) and unit default 'unknown' when not supplied.
    expect(parseOpenDx(text).unit).toBe('unknown');
    expect(ktPerEToMilliVolts(-1, 298.15)).toBeCloseTo(-25.6926, 3);
  });

  it('rejects non-axis-aligned delta basis by default but supports full 3x3 basis when opted in', () => {
    // Sheared basis: step i has +0.1 y component; trilinear in fractional basis coords stays exact.
    const nx = 3, ny = 3, nz = 3;
    const origin = [0, 0, 0];
    const d0 = [1, 0.1, 0], d1 = [0, 1, 0], d2 = [0, 0, 1];
    const f = (u: number, v: number, w: number) => 3 * u - 2 * v + 0.5 * w;
    const vals: number[] = [];
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < ny; j++)
        for (let k = 0; k < nz; k++) vals.push(f(i, j, k));
    const text = [
      `object 1 class gridpositions counts ${nx} ${ny} ${nz}`,
      `origin ${origin.join(' ')}`,
      `delta ${d0.join(' ')}`,
      `delta ${d1.join(' ')}`,
      `delta ${d2.join(' ')}`,
      `object 3 class array type float rank 0 items ${nx * ny * nz} data follows`,
      vals.join(' '),
    ].join('\n');
    expect(() => parseOpenDx(text)).toThrow(/non-axis-aligned/);
    const sheared = parseOpenDx(text, { requireAxisAligned: false });
    expect(sheared.axisAligned).toBe(false);
    // Fractional coords (0.3, 0.6, 0.4) -> position = origin + 0.3*d0 + 0.6*d1 + 0.4*d2.
    const pos: [number, number, number] = [0.3 * 1 + 0.6 * 0, 0.3 * 0.1 + 0.6 * 1, 0.4];
    expect(sampleOpenDxGrid(sheared, pos)).toBeCloseTo(f(0.3, 0.6, 0.4), 6);
  });

  it('enforces voxel cap and binary little-endian float32 decoding', () => {
    const { text } = makeLinearFieldDx();
    expect(() => parseOpenDx(text, { voxelCap: 100 })).toThrow(/exceeds cap/);

    // Binary little-endian float32 round trip with non-ASCII-aligned header check.
    const nx = 2, ny = 2, nz = 2;
    const header = [
      `object 1 class gridpositions counts ${nx} ${ny} ${nz}`,
      'origin 1 2 3',
      'delta 2 0 0',
      'delta 0 3 0',
      'delta 0 0 4',
      `object 3 class array type float rank 0 items 8 binary little endian data follows`,
    ].join('\n') + '\n';
    const enc = new TextEncoder().encode(header);
    const buf = new ArrayBuffer(enc.byteLength + 32);
    new Uint8Array(buf).set(enc);
    const dv = new DataView(buf);
    // Deliberately non-separable permutation-sensitive values.
    const vals = [0.25, -1.5, 3.75, 9.125, 42, -7, 0.5, 100];
    vals.forEach((v, idx) => dv.setFloat32(enc.byteLength + idx * 4, v, true));
    const g = parseOpenDx(new Uint8Array(buf));
    // Values ordered z fastest: (i=1,j=0,k=1) is index 5.
    expect(g.values[5]).toBe(-7);
    // Point at grid index (1, 0, 1) = origin + d0 + d2 = (3, 2, 7).
    expect(sampleOpenDxGrid(g, [3, 2, 7])).toBeCloseTo(-7, 6);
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
        const val = sampleOpenDxGrid(grid, location.position);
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
      const val = sampleOpenDxGrid(grid, positions[i]);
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
        return divergingColor(sampleOpenDxGrid(grid, loc.position), -5, 15, Color(0x7f7f7f));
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
    const grids = new Map<string, OpenDxGrid>([['test-field-sha256', grid]]);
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
        const v = g ? sampleOpenDxGrid(g, loc.position) : undefined;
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
      expect(rgbBytes(c)).toEqual(rgbBytes(divergingColor(sampleOpenDxGrid(grid, probePos), -5, 15)));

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
