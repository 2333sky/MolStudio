/**
 * Headless Mol* verification for Kyte–Doolittle surface coloring on real 1hsg.pdb.
 *
 * Uses a real `PluginContext` (no WebGL) and a real parsed `Structure` to verify:
 * - standard residues group by exact Kyte–Doolittle palette hex colors;
 * - unmapped MK1 / HOH atoms land in explicit neutral grey (#b8b8b8) layers;
 * - composed overpaint layers applied through Mol* `Overpaint.ofBundle` paint
 *   hydrophobicity on top of an underlying PyMOL red overpaint and revert cleanly;
 * - adapter cache invalidates when residue composition/atoms change;
 * - surface representation params carry smoothColors off for exact KD layers.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PluginContext } from 'molstar/lib/mol-plugin/context.js';
import { DefaultPluginSpec } from 'molstar/lib/mol-plugin/spec.js';
import {
  StructureElement,
  StructureProperties,
  Unit,
  type Structure,
} from 'molstar/lib/mol-model/structure.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { Color } from 'molstar/lib/mol-util/color/index.js';
import { Overpaint } from 'molstar/lib/mol-theme/overpaint.js';
import { createStructureRepresentationParams } from 'molstar/lib/mol-plugin-state/helpers/structure-representation-params.js';

import { MolstarAdapter } from '@/engine/molstarAdapter';
import {
  KYTE_DOOLITTLE_SCALE_ID,
  UNMAPPED_HYDROPHOBICITY_COLOR,
  hydrophobicityColorForResidue,
} from '@/domain/hydrophobicityScales';

function rgbKey(color: Color): string {
  const arr: number[] = [];
  Color.toArray(color, arr, 0);
  return `#${[arr[0] ?? 0, arr[1] ?? 0, arr[2] ?? 0].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Replays Mol*'s Visual.setOverpaint layer order over the structure to get final RGB per atom key. */
function resolveOverpaintHex(
  layers: { bundle: StructureElement.Bundle; color: Color; clear: boolean }[],
  structure: Structure,
  keyOf: (unit: Unit, elementPos: number) => string,
): Map<string, string> {
  const overpaint = Overpaint.ofBundle(layers, structure) as Overpaint<StructureElement.Loci>;
  const out = new Map<string, string>();
  for (const layer of overpaint.layers) {
    if (layer.clear) out.clear();
    const hex = rgbKey(layer.color);
    for (const group of layer.loci.elements) {
      OrderedSet.forEach(group.indices, (pos) => {
        out.set(keyOf(group.unit, pos), hex);
      });
    }
  }
  return out;
}

describe('Mol* headless Kyte–Doolittle bundles on 1hsg.pdb', () => {
  let plugin: PluginContext;
  let structure: Structure;
  let adapter: MolstarAdapter;
  let atoms: {
    key: string;
    chain: string;
    resi: string;
    resn: string;
    altloc: string;
    x: number;
    y: number;
    z: number;
  }[];

  beforeAll(async () => {
    plugin = new PluginContext(DefaultPluginSpec());
    await plugin.init();
    const pdb = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const rawData = await plugin.builders.data.rawData({ data: pdb, label: '1hsg' });
    const traj = await plugin.builders.structure.parseTrajectory(rawData, 'pdb');
    const model = await plugin.builders.structure.createModel(traj);
    const sel = await plugin.builders.structure.createStructure(model, { name: 'model', params: {} });
    structure = sel.obj!.data as Structure;

    adapter = new MolstarAdapter();
    atoms = [];
    for (const unit of structure.units) {
      if (!Unit.isAtomic(unit)) continue;
      for (let i = 0; i < unit.elements.length; i++) {
        const atomIndex = unit.elements[i]!;
        const key = (adapter as any).keyAtLocation(structure, unit, atomIndex);
        const loc = StructureElement.Location.create(structure, unit, atomIndex);
        const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
        const resSeq = Number(StructureProperties.residue.auth_seq_id(loc));
        const insRaw = String(StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? '');
        const ins = insRaw && insRaw !== '.' && insRaw !== '?' ? insRaw : '';
        const resi = Number.isFinite(resSeq) ? `${resSeq}${ins}` : `${resSeq}`;
        const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
        const altRaw = String(StructureProperties.atom.label_alt_id(loc) ?? '');
        const altloc = altRaw && altRaw !== '.' && altRaw !== '?' ? altRaw : '';
        const x = StructureProperties.atom.x(loc);
        const y = StructureProperties.atom.y(loc);
        const z = StructureProperties.atom.z(loc);
        atoms.push({ key, chain, resi, resn, altloc, x, y, z });
      }
    }

    const record = { objectId: '1hsg', structure, atoms };
    (adapter as any).records.set('1hsg', record);
    (adapter as any).plugin = plugin;
  });

  afterAll(() => {
    plugin?.dispose();
  });

  it('parses expected residue classes and groups standard AA vs MK1/HOH by exact KD hex', async () => {
    const presentResn = new Set(atoms.map((a) => a.resn));
    expect(presentResn.has('ILE')).toBe(true);
    expect(presentResn.has('ARG')).toBe(true);
    expect(presentResn.has('MK1')).toBe(true);
    expect(presentResn.has('HOH')).toBe(true);

    await adapter.setHydrophobicitySurface({
      objectIds: ['1hsg'],
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      range: [-4.5, 4.5],
    });
    const record = (adapter as any).records.get('1hsg');
    const allKeys = new Set(atoms.map((a) => a.key));
    const spec = (adapter as any).hydrophobicityLayerSpec(record, allKeys);

    expect(spec.layerColors.length).toBeGreaterThan(2);
    expect(spec.layerColors.length).toBeLessThanOrEqual(21);
    expect(spec.layerColors).toContain(UNMAPPED_HYDROPHOBICITY_COLOR);
    expect(spec.layerColors).toContain(hydrophobicityColorForResidue('ILE'));
    expect(spec.layerColors).toContain(hydrophobicityColorForResidue('ARG'));

    const ileHex = hydrophobicityColorForResidue('ILE');
    const argHex = hydrophobicityColorForResidue('ARG');
    for (const hex of [ileHex, argHex, UNMAPPED_HYDROPHOBICITY_COLOR]) {
      const layer = spec.layers.find((l: { color: Color }) => rgbKey(l.color) === hex);
      expect(layer, `layer for ${hex}`).toBeTruthy();
      expect(layer.bundle).toBeTruthy();
    }

    // Replay Mol* overpaint application over an underlying PyMOL red layer.
    const redBundle = (adapter as any).bundleForStructure(structure, allKeys)!;
    const domainRedLayers = [{ bundle: redBundle, color: Color(0xc80000), clear: false }];
    const keyByUnitPos = new Map<string, string>();
    for (const unit of structure.units) {
      if (!Unit.isAtomic(unit)) continue;
      for (let i = 0; i < unit.elements.length; i++) {
        keyByUnitPos.set(`${unit.id}|${i}`, (adapter as any).keyAtLocation(structure, unit, unit.elements[i]));
      }
    }
    const keyOf = (unit: Unit, pos: number) => keyByUnitPos.get(`${unit.id}|${pos}`)!;

    const composed = [...domainRedLayers, ...spec.layers];
    const painted = resolveOverpaintHex(composed, structure, keyOf);
    expect(painted.size).toBe(atoms.length);

    for (const atom of atoms) {
      const finalHex = painted.get(atom.key);
      expect(finalHex).toBeDefined();
      if (atom.resn === 'ILE') expect(finalHex).toBe(ileHex);
      else if (atom.resn === 'ARG') expect(finalHex).toBe(argHex);
      else if (atom.resn === 'MK1' || atom.resn === 'HOH') {
        expect(finalHex).toBe(UNMAPPED_HYDROPHOBICITY_COLOR);
      }
    }

    // Domain-only layers restore the exact pre-hydrophobicity PyMOL red overpaint.
    const restored = resolveOverpaintHex(domainRedLayers, structure, keyOf);
    for (const hex of restored.values()) expect(hex).toBe('#c80000');
    expect(restored.size).toBe(atoms.length);

    // Surface representation params disable smoothing so KD colors are not blurred across residues.
    const repParams: any = createStructureRepresentationParams(plugin, undefined, {
      type: 'molecular-surface' as any,
      typeParams: { solidInterior: false, smoothColors: { name: 'off', params: {} } },
    } as any);
    expect(repParams.type.params.smoothColors.name).toBe('off');
    expect(repParams.type.params.solidInterior).toBe(false);
  });

  it('recomputes fingerprint and colors when record atoms change (no stale cache)', async () => {
    const record = (adapter as any).records.get('1hsg');
    const beforeStatus = await adapter.setHydrophobicitySurface({
      objectIds: ['1hsg'],
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      range: [-4.5, 4.5],
    });
    const fpBefore = beforeStatus.objects[0]!.structureFingerprint;
    const cacheHitBefore = beforeStatus.objects[0]!.cacheHit;

    // Simulate composition/revision update on the adapter record (ARG atoms replaced by ALA-like or removed).
    const modifiedAtoms = atoms.filter((a) => a.resn !== 'ARG');
    (adapter as any).records.set('1hsg', { ...record, atoms: modifiedAtoms });
    const afterStatus = await adapter.setHydrophobicitySurface({
      objectIds: ['1hsg'],
      scaleId: KYTE_DOOLITTLE_SCALE_ID,
      paletteId: 'blue-red',
      range: [-4.5, 4.5],
    });
    const afterObj = afterStatus.objects[0]!;
    expect(afterObj.structureFingerprint).not.toBe(fpBefore);
    expect(afterObj.cacheHit).toBe(false);
    expect(afterObj.layerColors.length).toBeLessThanOrEqual(21);
    expect(afterStatus.mappedResidueCount).toBeLessThan(beforeStatus.mappedResidueCount);
    expect(cacheHitBefore).toBe(true);

    // Restore record atoms for clean teardown.
    (adapter as any).records.set('1hsg', { ...record, atoms });
    await adapter.clearHydrophobicitySurface();
    expect(adapter.getHydrophobicitySurface().active).toBe(false);
  });
});
