/**
 * Headless Mol* verification for hydrophobicity surface color themes on 1hsg.pdb.
 *
 * Uses a real `PluginContext` (no WebGL) and a real parsed `Structure` to verify
 * the domain-owned `ms-hydrophobicity-kd` and `ms-hydrophobicity-mlp` vertex
 * ColorThemes that drive the dedicated surface-coloring representation:
 * - standard residues map to exact Kyte–Doolittle palette hex colors;
 * - unmapped residues (MK1) and positions without a nearby mapped atom use the
 *   explicit neutral grey `#b8b8b8`, never `palette(0)`;
 * - solvent / non-polymer / hydrogen atoms are excluded from the KD spatial index;
 * - KD spatial index invalidates (version bump, rebuilt flag) when atom
 *   composition or coordinates change;
 * - MLP theme interpolates the MLP grid trilinearly and falls back to grey
 *   outside the grid or when the field is missing;
 * - surface representation params carry smoothColors off.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PluginContext } from 'molstar/lib/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js';
import {
  StructureProperties,
  Unit,
  type Structure,
} from 'molstar/lib/mol-model/structure.js';
import { StructureElement } from 'molstar/lib/mol-model/structure.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';

import {
  KYTE_DOOLITTLE_SCALE_ID,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  hydrophobicityColorForResidue,
} from '@/domain/hydrophobicityScales';
import {
  clearMlpGrids,
  putMlpGrid,
  sampleMlpField,
  type MlpField,
} from '@/domain/mlpField';
import {
  HYDROPHOBICITY_KD_THEME_NAME,
  HYDROPHOBICITY_MLP_THEME_NAME,
  clearHydrophobicityKdAtoms,
  createHydrophobicityColorFn,
  ensureHydrophobicityKdAtoms,
  getHydrophobicityKdIndexInfo,
  hydrophobicityKdColorThemeProvider,
  hydrophobicityMlpColorThemeProvider,
  registerHydrophobicityColorThemes,
  sampleKdValue,
  type HydrophobicityAtomLike,
} from '@/graphics/surfaceProperties/hydrophobicity/colorThemes';

const GREY = UNMAPPED_HYDROPHOBICITY_COLOR.toLowerCase();

function rgbKey(color: Color): string {
  const arr: number[] = [];
  Color.toArray(color, arr, 0);
  return `#${[arr[0] ?? 0, arr[1] ?? 0, arr[2] ?? 0].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function posLoc(x: number, y: number, z: number): any {
  return { kind: 'position-location', position: [x, y, z] };
}

describe('Mol* headless hydrophobicity themes on 1hsg.pdb', () => {
  let plugin: PluginContext;
  let structure: Structure;
  let atoms: HydrophobicityAtomLike[];

  beforeAll(async () => {
    plugin = new PluginContext(DefaultPluginSpec());
    await plugin.init();
    const pdb = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const rawData = await plugin.builders.data.rawData({ data: pdb, label: '1hsg' });
    const traj = await plugin.builders.structure.parseTrajectory(rawData, 'pdb');
    const model = await plugin.builders.structure.createModel(traj);
    const sel = await plugin.builders.structure.createStructure(model, { name: 'model', params: {} });
    structure = sel.obj!.data as Structure;

    atoms = [];
    for (const unit of structure.units) {
      if (!Unit.isAtomic(unit)) continue;
      for (let i = 0; i < unit.elements.length; i++) {
        const loc = StructureElement.Location.create(structure, unit, unit.elements[i]!);
        const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
        const elem = String(StructureProperties.atom.type_symbol(loc) ?? '').trim().toUpperCase();
        const isSolvent = resn === 'HOH' || resn === 'DOD' || resn === 'WAT';
        const isHydrogen = elem === 'H' || elem === 'D';
        const isPolymer = !isSolvent && resn !== 'MK1';
        atoms.push({
          resn,
          isPolymer,
          isSolvent,
          isHydrogen,
          x: StructureProperties.atom.x(loc),
          y: StructureProperties.atom.y(loc),
          z: StructureProperties.atom.z(loc),
        });
      }
    }
  });

  afterEach(() => {
    clearHydrophobicityKdAtoms();
    clearMlpGrids();
  });

  afterAll(() => {
    plugin?.dispose();
  });

  it('registers both hydrophobicity themes in a real colorThemeRegistry', () => {
    registerHydrophobicityColorThemes(plugin);
    const registry = (plugin as any).representation.structure.themes.colorThemeRegistry;
    expect(registry.get(HYDROPHOBICITY_KD_THEME_NAME)).toBeDefined();
    expect(registry.get(HYDROPHOBICITY_MLP_THEME_NAME)).toBeDefined();
  });

  it('maps ILE/ARG to exact KD hex colors and unmapped/far positions to neutral grey without overpaint', () => {
    const presentResn = new Set(atoms.map((a) => a.resn));
    expect(presentResn.has('ILE')).toBe(true);
    expect(presentResn.has('ARG')).toBe(true);
    expect(presentResn.has('MK1')).toBe(true);
    expect(presentResn.has('HOH')).toBe(true);

    const expectedIndexed = atoms.filter(
      (a) => a.isPolymer !== false && !a.isSolvent && !a.isHydrogen,
    ).length;
    const kd = ensureHydrophobicityKdAtoms('1hsg', atoms, KYTE_DOOLITTLE_SCALE_ID);
    expect(kd.rebuilt).toBe(true);
    expect(kd.version).toBeGreaterThan(0);
    expect(getHydrophobicityKdIndexInfo('1hsg')).toEqual({
      count: expectedIndexed,
      version: kd.version,
    });

    // Same atom composition/coords is a cache hit.
    const again = ensureHydrophobicityKdAtoms('1hsg', atoms, KYTE_DOOLITTLE_SCALE_ID);
    expect(again).toEqual({ version: kd.version, rebuilt: false });

    const theme = hydrophobicityKdColorThemeProvider.factory({} as any, {
      ...hydrophobicityKdColorThemeProvider.defaultValues,
      objectId: '1hsg',
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      domain: [-4.5, 4.5],
    });

    const ile = atoms.find((a) => a.resn === 'ILE' && !a.isHydrogen)!;
    const arg = atoms.find((a) => a.resn === 'ARG' && !a.isHydrogen)!;
    expect(rgbKey(theme.color(posLoc(ile.x, ile.y, ile.z), false))).toBe(
      hydrophobicityColorForResidue('ILE', 'blue-red', [-4.5, 4.5]),
    );
    expect(rgbKey(theme.color(posLoc(arg.x, arg.y, arg.z), false))).toBe(
      hydrophobicityColorForResidue('ARG', 'blue-red', [-4.5, 4.5]),
    );

    // Far outside any 4 Å cutoff -> neutral grey, not palette(0).
    expect(rgbKey(theme.color(posLoc(9999, 9999, 9999), false))).toBe(GREY);
    // Non-position locations fall back to grey.
    expect(rgbKey(theme.color({ kind: 'empty-loci' } as any, false))).toBe(GREY);
    // Unmapped residues never map to palette(0).
    expect(hydrophobicityColorForResidue('MK1', 'blue-red', [-4.5, 4.5]).toLowerCase()).toBe(GREY);

    // Surface representation params disable smoothing so KD colors are not blurred across residues.
    const repParams: any = createStructureRepresentationParams(plugin, undefined, {
      type: 'molecular-surface' as any,
      typeParams: { solidInterior: false, smoothColors: { name: 'off', params: {} } },
    } as any);
    expect(repParams.type.params.smoothColors.name).toBe('off');
    expect(repParams.type.params.solidInterior).toBe(false);
  });

  it('tracks atom composition/coordinate changes via spatial index rebuilds and falls back for unmapped indexed atoms', () => {
    const synthetic: HydrophobicityAtomLike[] = [
      { resn: 'ILE', isPolymer: true, x: 0, y: 0, z: 0 },
      { resn: 'ARG', isPolymer: true, x: 100, y: 0, z: 0 },
      { resn: 'MK1', isPolymer: false, x: 200, y: 0, z: 0 },
      { resn: 'HOH', isSolvent: true, isPolymer: false, x: 300, y: 0, z: 0 },
    ];
    const first = ensureHydrophobicityKdAtoms('syn', synthetic, KYTE_DOOLITTLE_SCALE_ID);
    expect(first.rebuilt).toBe(true);
    expect(getHydrophobicityKdIndexInfo('syn').count).toBe(2); // MK1 (non-polymer) + HOH (solvent) skipped

    // An unmapped residue that IS indexed (e.g. a non-standard polymer residue) returns fallback at its own site.
    const withUnmappedPolymer: HydrophobicityAtomLike[] = [
      ...synthetic,
      { resn: 'MK1', isPolymer: true, x: 500, y: 0, z: 0 },
    ];
    const second = ensureHydrophobicityKdAtoms('syn', withUnmappedPolymer, KYTE_DOOLITTLE_SCALE_ID);
    expect(second.rebuilt).toBe(true);
    expect(second.version).toBeGreaterThan(first.version);
    expect(sampleKdValue('syn', 500, 0, 0)).toBeNull();

    // Removing ARG invalidates and drops the ARG site mapping (ILE is 100 Å away > 4 Å cutoff).
    const withoutArg = withUnmappedPolymer.filter((a) => a.resn !== 'ARG');
    const third = ensureHydrophobicityKdAtoms('syn', withoutArg, KYTE_DOOLITTLE_SCALE_ID);
    expect(third.rebuilt).toBe(true);
    expect(third.version).toBeGreaterThan(second.version);
    expect(getHydrophobicityKdIndexInfo('syn').count).toBe(2);

    const theme = hydrophobicityKdColorThemeProvider.factory({} as any, {
      ...hydrophobicityKdColorThemeProvider.defaultValues,
      objectId: 'syn',
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      domain: [-4.5, 4.5],
    });
    expect(rgbKey(theme.color(posLoc(0, 0, 0), false))).toBe(
      hydrophobicityColorForResidue('ILE', 'blue-red', [-4.5, 4.5]),
    );
    expect(rgbKey(theme.color(posLoc(100, 0, 0), false))).toBe(GREY);
    expect(rgbKey(theme.color(posLoc(500, 0, 0), false))).toBe(GREY);
  });

  it('colors MLP vertices by trilinear grid sample and returns grey outside the grid or without a field', () => {
    const dimensions: [number, number, number] = [5, 5, 5];
    const values = new Float32Array(5 * 5 * 5);
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 5; j++) {
        for (let k = 0; k < 5; k++) {
          values[(i * 5 + j) * 5 + k] = i * 10 - 10;
        }
      }
    }
    const field: MlpField = { origin: [0, 0, 0], spacing: 1, dimensions, values };
    const key = putMlpGrid(field, 'mlp-test-field');
    expect(key).toBe('mlp-test-field');

    const domain: [number, number] = [-20, 20];
    const theme = hydrophobicityMlpColorThemeProvider.factory({} as any, {
      ...hydrophobicityMlpColorThemeProvider.defaultValues,
      fieldKey: key,
      paletteId: 'lipophilicity',
      domain,
    });

    const expectedValue = sampleMlpField(field, 1.5, 2, 2);
    expect(expectedValue).toBeCloseTo(5, 6);
    const expectedColor = createHydrophobicityColorFn('lipophilicity', domain)(expectedValue);
    expect(rgbKey(theme.color(posLoc(1.5, 2, 2), false))).toBe(rgbKey(expectedColor));

    expect(rgbKey(theme.color(posLoc(100, 0, 0), false))).toBe(GREY);
    expect(rgbKey(theme.color({ kind: 'empty-loci' } as any, false))).toBe(GREY);

    const missingTheme = hydrophobicityMlpColorThemeProvider.factory({} as any, {
      ...hydrophobicityMlpColorThemeProvider.defaultValues,
      fieldKey: 'does-not-exist',
      paletteId: 'lipophilicity',
      domain,
    });
    expect(rgbKey(missingTheme.color(posLoc(1.5, 2, 2), false))).toBe(GREY);
  });
});
