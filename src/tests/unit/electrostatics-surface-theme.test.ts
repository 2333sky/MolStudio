import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PluginContext } from 'molstar/lib/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { createColors } from 'molstar/lib/mol-geo/geometry/color-data.js';
import { Mesh } from 'molstar/lib/mol-geo/geometry/mesh/mesh.js';
import { StructureElement, StructureProperties, type Structure } from 'molstar/lib/mol-model/structure.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { Mat4 } from 'molstar/lib/mol-math/linear-algebra.js';
import { ValueCell } from 'molstar/lib/mol-util/value-cell.js';

import { parseDxGrid, sampleTrilinear, type ElectrostaticGridV1 } from '../../domain/electrostatics';
import {
  FALLBACK_POTENTIAL_COLOR,
  potentialToColor,
  type PaletteId,
} from '../../graphics/electrostatics/palette';
import { electrostaticGridStore } from '../../graphics/electrostatics/sampling';
import {
  ELECTROSTATICS_THEME_NAME,
  electrostaticsColorThemeProvider,
  registerElectrostaticsColorTheme,
  unregisterElectrostaticsColorTheme,
} from '../../graphics/electrostatics/theme';

const FIXTURE_DIR = resolve(process.cwd(), 'services/electrostatics/fixtures');
const pdbText = readFileSync(resolve(FIXTURE_DIR, '1crn.pdb'), 'utf8');
const dxText = gunzipSync(readFileSync(resolve(FIXTURE_DIR, 'pot.dx.gz'))).toString('utf8');
const ref = JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'reference_apbs.json'), 'utf8'));

let plugin: PluginContext;
let structure: Structure;
let grid: ElectrostaticGridV1;

beforeAll(async () => {
  grid = parseDxGrid(dxText, {
    lengthUnits: 'angstrom',
    structureFingerprint: ref.structureFingerprint,
    prepParams: ref.prepParams,
    solverVersion: ref.environment.apbsVersion,
    solverParameters: ref.solverParameters,
    cacheKey: ref.cacheKey,
    provenance: { pdb2pqrVersion: ref.environment.pdb2pqrVersion, apbsInput: ref.commands.apbsInput },
  });
  electrostaticGridStore.clear();

  plugin = new PluginContext(DefaultPluginSpec());
  await plugin.init();
  const rawData = await plugin.builders.data.rawData({ data: pdbText, label: '1crn' });
  const traj = await plugin.builders.structure.parseTrajectory(rawData, 'pdb');
  const model = await plugin.builders.structure.createModel(traj);
  const sel = await plugin.builders.structure.createStructure(model);
  structure = sel.obj!.data as Structure;
});

afterAll(() => {
  electrostaticGridStore.clear();
  plugin?.dispose();
});

function colorsForPositions(
  positions: [number, number, number][],
  props: { fieldKey: string; paletteId: PaletteId; domain: [number, number]; offset?: number },
): Uint8Array {
  const fieldKey = props.fieldKey;
  const theme = electrostaticsColorThemeProvider.factory({} as any, {
    fieldKey,
    paletteId: props.paletteId,
    domain: props.domain,
    offset: props.offset ?? 1.4,
    fallbackColor: FALLBACK_POTENTIAL_COLOR,
  } as any);

  const n = positions.length;
  const verts = new Float32Array(positions.flat());
  const normals = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) normals[i * 3 + 2] = 1;
  // Triangulate (n - 2) dummy triangles just to have valid indices; color-data only needs vertices.
  const indices = new Uint32Array(Math.max(3, (n - 2) * 3));
  const groups = new Float32Array(n).fill(0);
  const mesh = Mesh.create(verts, indices, normals, groups, n, 0);
  const posIt = Mesh.Utils.createPositionIterator(mesh, {
    aTransform: ValueCell.create(Mat4.identity()),
    instanceCount: ValueCell.create(1),
  } as any);
  const cd = createColors(posIt, posIt, theme as any);
  expect(cd.dColorType.ref.value).toBe('vertex');
  return new Uint8Array(cd.tColor.ref.value.array);
}

function rgbAt(arr: Uint8Array, vertexIndex: number): [number, number, number] {
  return [arr[vertexIndex * 3]!, arr[vertexIndex * 3 + 1]!, arr[vertexIndex * 3 + 2]!];
}

describe('Mol* electrostatics vertex colorTheme (ms-electrostatics)', () => {
  it('registers idempotently on a Mol* ColorTheme.Registry with kT/e label, vertex granularity and smoothColors off', () => {
    const registry = plugin.representation.structure.themes.colorThemeRegistry;
    registerElectrostaticsColorTheme(registry);
    registerElectrostaticsColorTheme(plugin as any); // plugin overload, idempotent
    expect(registry.has(electrostaticsColorThemeProvider)).toBe(true);
    expect(registry.get(ELECTROSTATICS_THEME_NAME)).toBe(electrostaticsColorThemeProvider);
    expect(electrostaticsColorThemeProvider.label).toContain('kT/e');
    expect(electrostaticsColorThemeProvider.isApplicable({ structure } as any)).toBe(true);
    expect(electrostaticsColorThemeProvider.isApplicable({ structure: null } as any)).toBe(false);

    const props = { fieldKey: 'esg:test', paletteId: 'red-white-blue' as const, domain: [-5, 5] as [number, number] };
    const repParams: any = createStructureRepresentationParams(plugin, structure, {
      type: 'molecular-surface',
      color: electrostaticsColorThemeProvider.name,
      colorParams: props,
      typeParams: { smoothColors: { name: 'off', params: {} } },
    } as any);
    expect(repParams.colorTheme.name).toBe('ms-electrostatics');
    expect(repParams.colorTheme.params.fieldKey).toBe('esg:test');
    expect(repParams.colorTheme.params.paletteId).toBe('red-white-blue');
    expect(repParams.colorTheme.params.domain).toEqual([-5, 5]);
    expect(repParams.type.params.smoothColors).toEqual({ name: 'off', params: {} });
    // Only fieldKey is serialized into theme params — never multi-MB grid values.
    const serialized = JSON.parse(JSON.stringify(repParams.colorTheme.params));
    expect(serialized.fieldKey).toBe('esg:test');
    expect(JSON.stringify(serialized).length).toBeLessThan(1000);

    unregisterElectrostaticsColorTheme(registry);
    expect(registry.has(electrostaticsColorThemeProvider)).toBe(false);
    registerElectrostaticsColorTheme(registry);
  });

  it('samples in PDB Angstrom coordinates: Mol* local conformation operator is identity and atom xyz match 1crn.pdb', () => {
    const atomLines = pdbText.split('\n').filter((l) => l.startsWith('ATOM'));
    const unit = structure.units[0]!;
    expect(unit.conformation.operator.isIdentity).toBe(true);
    for (const u of structure.units) expect(u.conformation.operator.isIdentity).toBe(true);

    const checked = Math.min(80, atomLines.length);
    for (let i = 0; i < checked; i++) {
      const line = atomLines[i]!;
      const px = Number(line.slice(30, 38).trim());
      const py = Number(line.slice(38, 46).trim());
      const pz = Number(line.slice(46, 54).trim());
      const elemIdx = OrderedSet.getAt(unit.elements, i);
      const loc = StructureElement.Location.create(structure, unit, elemIdx);
      expect(StructureProperties.atom.x(loc)).toBeCloseTo(px, 3);
      expect(StructureProperties.atom.y(loc)).toBeCloseTo(py, 3);
      expect(StructureProperties.atom.z(loc)).toBeCloseTo(pz, 3);
    }
  });

  it('maps negative potential to red and positive to blue via real createColors, with exact RGB byte equality', () => {
    const fieldKey = electrostaticGridStore.put(grid);
    const negPoint = ref.probes.reduce((best: any, p: any) => (p.potential < best.potential ? p : best), ref.probes[0]).point as [number, number, number];
    const posPoint = ref.probes.reduce((best: any, p: any) => (p.potential > best.potential ? p : best), ref.probes[0]).point as [number, number, number];
    const points: [number, number, number][] = [negPoint, posPoint];

    const domain: [number, number] = [-20, 20];
    // Exact position comparison disables the default 1.4 Å ChimeraX normal offset.
    const rgb = colorsForPositions(points, { fieldKey, paletteId: 'red-white-blue', domain, offset: 0 });
    const negRgb = rgbAt(rgb, 0);
    const posRgb = rgbAt(rgb, 1);
    expect(negRgb[0]).toBeGreaterThan(negRgb[2]); // red dominant
    expect(posRgb[2]).toBeGreaterThan(posRgb[0]); // blue dominant

    const expectedNeg = sampleTrilinear(grid, negPoint[0], negPoint[1], negPoint[2], { outside: 'clamp' });
    const expectedPos = sampleTrilinear(grid, posPoint[0], posPoint[1], posPoint[2], { outside: 'clamp' });
    expect(negRgb).toEqual(Color.toArray(potentialToColor(expectedNeg, 'red-white-blue', domain), [], 0));
    expect(posRgb).toEqual(Color.toArray(potentialToColor(expectedPos, 'red-white-blue', domain), [], 0));

    // Default ChimeraX 1.4 Å surface-normal offset samples along mesh normals (+z in this dummy mesh).
    const offsetRgb = colorsForPositions(points, { fieldKey, paletteId: 'red-white-blue', domain, offset: 1.4 });
    const offsetNeg = sampleTrilinear(grid, negPoint[0], negPoint[1], negPoint[2] + 1.4, { outside: 'clamp' });
    expect(rgbAt(offsetRgb, 0)).toEqual(
      Color.toArray(potentialToColor(offsetNeg, 'red-white-blue', domain), [], 0),
    );
  });

  it('changes surface colors when symmetric range R changes (R=2 vs R=20) and when palette polarity flips', () => {
    const fieldKey = electrostaticGridStore.put(grid);
    const negPoint = ref.probes.reduce((best: any, p: any) => (p.potential < best.potential ? p : best), ref.probes[0]).point as [number, number, number];
    const posPoint = ref.probes.reduce((best: any, p: any) => (p.potential > best.potential ? p : best), ref.probes[0]).point as [number, number, number];
    const points: [number, number, number][] = [negPoint, posPoint];

    const r2 = colorsForPositions(points, { fieldKey, paletteId: 'red-white-blue', domain: [-2, 2] });
    const r20 = colorsForPositions(points, { fieldKey, paletteId: 'red-white-blue', domain: [-20, 20] });
    expect(Array.from(r2.slice(0, 6))).not.toEqual(Array.from(r20.slice(0, 6)));

    const inverted = colorsForPositions(points, { fieldKey, paletteId: 'blue-white-red', domain: [-20, 20] });
    const invNeg = rgbAt(inverted, 0);
    const invPos = rgbAt(inverted, 1);
    expect(invNeg[2]).toBeGreaterThan(invNeg[0]); // negative now blue
    expect(invPos[0]).toBeGreaterThan(invPos[2]); // positive now red
  });

  it('returns neutral fallback color (never a fabricated potential) when fieldKey is evicted or missing', () => {
    const fieldKey = electrostaticGridStore.put(grid);
    electrostaticGridStore.delete(fieldKey);
    const fallbackRgb: [number, number, number] = [0x9c, 0xa3, 0xaf];
    const out = colorsForPositions(
      [
        [0, 0, 0],
        [1, 1, 1],
      ],
      { fieldKey, paletteId: 'red-white-blue', domain: [-5, 5] },
    );
    expect(rgbAt(out, 0)).toEqual(fallbackRgb);
    expect(rgbAt(out, 1)).toEqual(fallbackRgb);
  });
});
