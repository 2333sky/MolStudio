import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VdwRadius } from 'molstar/lib/mol-model/structure/model/properties/atomic/measures.js';
import { ElementSymbol } from 'molstar/lib/mol-model/structure/model/types.js';
import { vdwRadiusOf } from '@/tools/colorThemes';
import { buildSpatialGrid } from '@/domain/spatialGrid';
import { detectMmcifModelCount, detectMmcifModelCountAsync } from '@/domain/mmcif';
import { matchSequencePairs } from '@/domain/superpose';
import { finalizeAtoms, type AtomBond, type AtomRecord } from '@/domain/atoms';
import { computeHydrogens } from '@/tools/hydrogens';
import {
  computeHeadlessInteractions,
  describeInteractionThresholds,
  loadHeadlessStructure,
} from '@/engine/molstarCore';
import type { DomainObject } from '@/domain/state';

const ROOT = process.cwd();
const PDB_1HSG = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
const CIF_1HSG = readFileSync(resolve(ROOT, 'tests/e2e/fixtures/1hsg.cif'), 'utf8');

function makeChainObject(id: string, residues: string[], offset: [number, number, number]): DomainObject {
  const raw = residues.flatMap((resn, idx) => {
    const x = idx * 3.8 + offset[0];
    const y = Math.sin(idx) * 1.5 + offset[1];
    const z = Math.cos(idx) * 1.2 + offset[2];
    return [
      { chain: 'A', resSeq: idx + 1, insCode: '', resn, name: 'N', altloc: '', elem: 'N', x: x - 0.5, y, z, isPolymer: true, isSolvent: false },
      { chain: 'A', resSeq: idx + 1, insCode: '', resn, name: 'CA', altloc: '', elem: 'C', x, y, z, isPolymer: true, isSolvent: false },
      { chain: 'A', resSeq: idx + 1, insCode: '', resn, name: 'C', altloc: '', elem: 'C', x: x + 0.5, y: y + 0.3, z, isPolymer: true, isSolvent: false },
      { chain: 'A', resSeq: idx + 1, insCode: '', resn, name: 'O', altloc: '', elem: 'O', x: x + 0.8, y: y + 1.0, z, isPolymer: true, isSolvent: false },
    ];
  });
  const table = finalizeAtoms(id, raw);
  return {
    id,
    name: id,
    format: 'pdb',
    sourceText: '',
    revision: 1,
    atoms: table.atoms,
    byKey: table.byKey,
    chains: table.chains,
    residueCount: table.residueCount,
    bonds: table.bonds,
    hasLigand: false,
    hasPlddt: false,
    ligandInstances: [],
  };
}

describe('Mol* 5.0 scientific module reuse', () => {
  it('reuses Mol* full periodic-table VdwRadius instead of a 22-element subset', () => {
    for (const elem of ['B', 'SI', 'PT', 'AU', 'HG', 'CD', 'AS']) {
      expect(vdwRadiusOf(elem)).toBe(VdwRadius(ElementSymbol(elem)));
    }
    // Boron (1.92 Å) and Silicon (2.1 Å) no longer fall back to carbon's 1.7 Å.
    expect(vdwRadiusOf('B')).not.toBe(1.7);
    expect(vdwRadiusOf('SI')).not.toBe(1.7);
    // Deuterium maps to hydrogen.
    expect(vdwRadiusOf('D')).toBe(VdwRadius(ElementSymbol('H')));
  });

  it('wraps Mol* GridLookup3D for radius find, check, and nearest queries', () => {
    const grid = buildSpatialGrid(
      [
        { x: 0, y: 0, z: 0 },
        { x: 2, y: 0, z: 0 },
        { x: 10, y: 0, z: 0 },
      ],
      3,
    );
    expect(grid.check(0.5, 0, 0, 1)).toBe(true);
    expect(grid.check(5, 0, 0, 1)).toBe(false);
    const found = grid.find(0, 0, 0, 2.5);
    expect(found.count).toBe(2);
    const nearest = grid.nearest(9, 0, 0, 1);
    expect(nearest.count).toBe(1);
    expect(nearest.indices[0]).toBe(2);
  });

  it('uses Mol* BLOSUM62 in superpose to align homologous chains with conservative substitutions', () => {
    const refSeq = ['MET', 'LEU', 'ASP', 'PHE', 'LYS', 'VAL', 'GLU', 'TYR', 'ILE', 'ARG'];
    // 100% conservatively substituted homolog (0 identical residues, all positive BLOSUM62 scores).
    const mobSeq = ['ILE', 'ILE', 'GLU', 'TYR', 'ARG', 'ILE', 'ASP', 'PHE', 'LEU', 'LYS'];
    const ref = makeChainObject('ref', refSeq, [0, 0, 0]);
    const mob = makeChainObject('mob', mobSeq, [10, -5, 3]);
    const matched = matchSequencePairs(mob, ref, 'ca');
    expect(matched.alignedResidues).toBe(10);
    expect(matched.pairs).toHaveLength(10);
  });

  it('uses Mol* CIF.parseText in detectMmcifModelCountAsync including multiline semicolon values', async () => {
    const cif = [
      'data_multiline',
      '_struct.title',
      ';',
      'loop_',
      '_atom_site.pdbx_PDB_model_num',
      '999',
      ';',
      'loop_',
      '_atom_site.id',
      '_atom_site.pdbx_PDB_model_num',
      '1 1',
      '2 2',
      '3 2',
      '#',
    ].join('\n');
    expect(await detectMmcifModelCountAsync(cif)).toBe(2);
    expect(detectMmcifModelCount(cif)).toBe(2);
    expect(await detectMmcifModelCountAsync(CIF_1HSG)).toBe(1);
  });

  it('honors formal bond order and Mol* ValenceModel hints in computeHydrogens', () => {
    // Carboxylate carbon C bonded to O1 (double) and O2 (single, negative charge):
    // ValenceModel says O2 has implicitH=0 (deprotonated) and C has implicitH=0.
    const mk = (name: string, elem: string, x: number, y: number): AtomRecord => ({
      key: `L:1:CAR:${name}`,
      objectId: 'obj',
      id: 1,
      chain: 'L',
      resi: '1',
      resSeq: 1,
      insCode: '',
      resn: 'CAR',
      name,
      altloc: '',
      elem,
      x,
      y,
      z: 0,
      isPolymer: false,
      isSolvent: false,
      isOrganic: true,
      isHydrogen: false,
      residueKey: 'L|1',
      bfactor: 0,
      occupancy: 1,
      segi: '',
      ss: '',
    });
    const c1 = mk('C1', 'C', 0, 0);
    const c2 = mk('C2', 'C', 1.5, 0);
    const o1 = mk('O1', 'O', 2.2, 1.1);
    const o2 = mk('O2', 'O', 2.2, -1.1);
    const bonds: AtomBond[] = [
      { a: c1.key, b: c2.key, order: 1 },
      { a: c2.key, b: o1.key, order: 2 },
      { a: c2.key, b: o2.key, order: 1 },
    ];
    const hints = new Map([
      [c1.key, { implicitH: 3, charge: 0, idealGeometry: 'tetrahedral' as const }],
      [c2.key, { implicitH: 0, charge: 0, idealGeometry: 'trigonal' as const }],
      [o1.key, { implicitH: 0, charge: 0 }],
      [o2.key, { implicitH: 0, charge: -1 }],
    ]);
    const placements = computeHydrogens([c1, c2, o1, o2], bonds, undefined, hints);
    // Only methyl C1 gets 3 hydrogens; deprotonated carboxylate O2 stays unprotonated.
    expect(placements.filter((h) => h.parentKey === c1.key)).toHaveLength(3);
    expect(placements.filter((h) => h.parentKey === o2.key)).toHaveLength(0);
  });

  it('loads 1HSG headlessly with Mol*, computes DSSP when HELIX/SHEET are stripped, extracts bond orders, valence hints, and NCI contacts', async () => {
    const strippedPdb = PDB_1HSG.split(/\r?\n/)
      .filter((line) => !line.startsWith('HELIX') && !line.startsWith('SHEET'))
      .join('\n');
    const loaded = await loadHeadlessStructure('1hsg', 'pdb', strippedPdb);

    expect(loaded.table.atoms.length).toBeGreaterThan(1500);
    // DSSP assigns beta sheets on HIV-1 protease even with HELIX/SHEET stripped.
    const sheetCount = loaded.table.atoms.filter((a) => a.ss === 'S').length;
    expect(sheetCount).toBeGreaterThan(100);
    // Formal bond orders extracted from Mol* bond graph.
    expect(loaded.table.bonds.some((b) => (b.order ?? 0) >= 2)).toBe(true);
    // ValenceModel populated for loaded atoms.
    expect(loaded.valenceHints.size).toBeGreaterThan(1000);

    // Real Mol* NCI computation purely on CPU (no WebGL/browser).
    const mk1Keys = new Set(
      loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key),
    );
    expect(mk1Keys.size).toBe(45);
    const contacts = await computeHeadlessInteractions(
      new Map([['1hsg', loaded]]),
      new Map([['1hsg', mk1Keys]]),
      5,
    );
    expect(contacts.length).toBeGreaterThan(0);
    expect(contacts.every((c) => c.ligandObjectId === '1hsg' && c.partnerObjectId === '1hsg')).toBe(true);
    expect(contacts.some((c) => c.category === 'Hydrogen Bond')).toBe(true);

    const thresholds = describeInteractionThresholds(5);
    expect(thresholds.find((t) => t.provider === 'hydrogen-bonds')).toMatchObject({
      enabled: true,
      distanceMax: 3.5,
    });
    expect(thresholds.find((t) => t.provider === 'weak-hydrogen-bonds')).toMatchObject({
      enabled: false,
    });
  });
});
