import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { finalizeAtoms, type AtomRecord, type RawAtom } from '@/domain/atoms';
import { parsePdbStructureFallback } from '@/domain/pdb';
import { applyTransformToAtoms, identityTransform } from '@/domain/rigid';
import {
  createDomainObject,
  emptyDomain,
  type DomainObject,
  type DomainState,
} from '@/domain/state';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import { buildDomainFromProject, parseProjectJson, serializeProject } from '@/persistence/project';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  isBackboneAtom,
  polymerChemKindOf,
  type SelectionEvalContext,
} from '@/selection/evaluate';

const ROOT = process.cwd();

const FIXTURES = {
  dna: {
    id: '1bna',
    path: 'tests/fixtures/selection/1bna.cif',
    sha256: '76d550f32963de46f4f3c63caacb530f91a24f333fbc4312766d240b14e8cf30',
  },
  mixed: {
    id: '1zbi',
    path: 'tests/fixtures/selection/1zbi.cif',
    sha256: '5ba4af29ce4be52459ffb8bbf6d5e81e87724ae5613309a9a12f82b975c87785',
  },
  modified: {
    id: '1ehz',
    path: 'tests/fixtures/selection/1ehz.cif',
    sha256: '3021dd2b6461f850bb66d6748d3c22a5e1bb6cc891c625c15d793f38215b28ab',
  },
} as const;

// Independent test-side expected sets (never imported from product constants).
const EXPECTED_RNA_BB = new Set([
  'P', 'OP1', 'OP2', 'O1P', 'O2P', "O5'", "C5'", "C4'", "C3'", "O3'", "O4'", "C1'", "C2'", "O2'",
]);
const EXPECTED_DNA_BB = new Set([
  'P', 'OP1', 'OP2', 'O1P', 'O2P', "O5'", "C5'", "C4'", "C3'", "O3'", "O4'", "C1'", "C2'",
]);
const EXPECTED_PROTEIN_BB = new Set(['N', 'CA', 'C', 'O', 'OXT']);
const LEGACY_DNA_RESN = new Set(['DA', 'DC', 'DG', 'DT', 'DI', 'DU']);
const LEGACY_RNA_RESN = new Set(['A', 'C', 'G', 'U', 'I', 'ADE', 'CYT', 'GUA', 'URA']);

function readFixture(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

async function loadObject(id: string, relPath: string, format: 'mmcif' | 'pdb' = 'mmcif'): Promise<DomainObject> {
  const sourceText = readFixture(relPath);
  const loaded = await loadHeadlessStructure(id, format, sourceText);
  const { object } = createDomainObject({
    id,
    name: id,
    format,
    sourceText,
    info: {
      table: loaded.table,
      warnings: [],
      hasLigand: loaded.table.atoms.some((a) => a.isOrganic),
      hasPlddt: false,
    },
  });
  return object;
}

function contextFor(objects: DomainObject[]): SelectionEvalContext {
  const state: DomainState = emptyDomain();
  state.objects.push(...objects);
  return createSelectionEvalContext(state);
}

function evalKeys(ctx: SelectionEvalContext, objectId: string, expr: string): Set<string> {
  return new Set(evaluateSelectionText(expr, ctx).get(objectId) ?? []);
}

function keysWhere(atoms: readonly AtomRecord[], pred: (a: AtomRecord) => boolean): Set<string> {
  return new Set(atoms.filter(pred).map((a) => a.key));
}

function legacyBackboneAtom(a: AtomRecord): boolean {
  if (!a.isPolymer) return false;
  if (LEGACY_DNA_RESN.has(a.resn) || LEGACY_RNA_RESN.has(a.resn)) return EXPECTED_RNA_BB.has(a.name);
  return EXPECTED_PROTEIN_BB.has(a.name);
}

function expectPolymerPartitionInvariants(ctx: SelectionEvalContext, objectId: string, atoms: readonly AtomRecord[]): void {
  const backbone = evalKeys(ctx, objectId, 'backbone');
  const sidechain = evalKeys(ctx, objectId, 'sidechain');
  const polymer = evalKeys(ctx, objectId, 'polymer');
  expect(backbone.size + sidechain.size).toBe(polymer.size);
  for (const k of backbone) {
    expect(sidechain.has(k)).toBe(false);
    expect(polymer.has(k)).toBe(true);
  }
  for (const k of sidechain) expect(backbone.has(k)).toBe(false);
  expect(backbone.size).toBeGreaterThan(0);
  expect(sidechain.size).toBeGreaterThan(0);

  const dna = evalKeys(ctx, objectId, 'dna');
  const rna = evalKeys(ctx, objectId, 'rna');
  const nucleic = evalKeys(ctx, objectId, 'nucleic');
  for (const k of dna) expect(rna.has(k)).toBe(false);
  expect(dna.size + rna.size).toBe(nucleic.size);
  for (const k of nucleic) expect(dna.has(k) || rna.has(k)).toBe(true);

  // Non-polymers never enter backbone, sidechain, nucleic, dna, or rna.
  const nonPolymerKeys = keysWhere(atoms, (a) => !a.isPolymer);
  for (const k of nonPolymerKeys) {
    expect(backbone.has(k)).toBe(false);
    expect(sidechain.has(k)).toBe(false);
    expect(nucleic.has(k)).toBe(false);
    expect(dna.has(k)).toBe(false);
    expect(rna.has(k)).toBe(false);
  }
}

function makeAtom(partial: Partial<AtomRecord> & Pick<AtomRecord, 'name'>): AtomRecord {
  return {
    key: partial.key ?? `A:1:UNK:${partial.name}`,
    objectId: 'syn',
    id: 1,
    chain: 'A',
    resi: '1',
    resSeq: 1,
    insCode: '',
    resn: 'UNK',
    altloc: '',
    elem: partial.name.startsWith('H') ? 'H' : partial.name.startsWith('N') ? 'N' : partial.name.startsWith('O') ? 'O' : partial.name.startsWith('P') ? 'P' : 'C',
    x: 0,
    y: 0,
    z: 0,
    isPolymer: true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: false,
    residueKey: 'A|1',
    bfactor: 0,
    occupancy: 1,
    segi: '',
    ss: '',
    ...partial,
  };
}

describe('selection nucleic-acid backbone (#33)', () => {
  it('fixture SHA-256 provenance integrity', () => {
    for (const f of Object.values(FIXTURES)) {
      expect(sha256Hex(readFixture(f.path))).toBe(f.sha256);
    }
  });

  describe('AC1: DNA and RNA fixture backbone atom membership', () => {
    it('1BNA DNA fixture: moleculeType=7 / chemCompType=dna linking, exact 13-atom backbone set without O2\'', async () => {
      const obj = await loadObject(FIXTURES.dna.id, FIXTURES.dna.path);
      const ctx = contextFor([obj]);
      const id = obj.id;
      const polymer = obj.atoms.filter((a) => a.isPolymer);
      expect(polymer.length).toBe(486);
      expect(polymer.every((a) => a.moleculeType === 7 && a.chemCompType === 'dna linking')).toBe(true);
      expect(polymer.every((a) => polymerChemKindOf(a) === 'dna')).toBe(true);
      // Canonical DNA has no O2' heavy atom.
      expect(obj.atoms.some((a) => a.name === "O2'")).toBe(false);

      const expectedBb = keysWhere(polymer, (a) => EXPECTED_DNA_BB.has(a.name));
      const backbone = evalKeys(ctx, id, 'backbone');
      expect(backbone).toEqual(expectedBb);
      expect(backbone.size).toBeGreaterThan(200);
      expect(evalKeys(ctx, id, 'dna')).toEqual(keysWhere(polymer, () => true));
      expect(evalKeys(ctx, id, 'nucleic')).toEqual(keysWhere(polymer, () => true));
      expect(evalKeys(ctx, id, 'rna').size).toBe(0);
      expectPolymerPartitionInvariants(ctx, id, obj.atoms);
    });

    it('1ZBI RNA chain C fixture: moleculeType=6 / chemCompType=rna linking, exact 14-atom backbone set per residue including O2\'', async () => {
      const obj = await loadObject(FIXTURES.mixed.id, FIXTURES.mixed.path);
      const ctx = contextFor([obj]);
      const id = obj.id;
      const rnaAtoms = obj.atoms.filter((a) => a.isPolymer && a.chain === 'C');
      expect(rnaAtoms.length).toBe(249);
      expect(rnaAtoms.every((a) => a.moleculeType === 6 && a.chemCompType === 'rna linking')).toBe(true);
      expect(new Set(rnaAtoms.map((a) => a.resn))).toEqual(new Set(['G', 'A', 'C', 'U']));

      // Per-residue exact backbone comparison against test-side expected names.
      const residueKeys = [...new Set(rnaAtoms.map((a) => a.residueKey))];
      expect(residueKeys.length).toBe(12);
      const backbone = evalKeys(ctx, id, 'backbone');
      for (const rk of residueKeys) {
        const resAtoms = rnaAtoms.filter((a) => a.residueKey === rk);
        const expectedResBb = keysWhere(resAtoms, (a) => EXPECTED_RNA_BB.has(a.name));
        const actualResBb = new Set(resAtoms.filter((a) => backbone.has(a.key)).map((a) => a.key));
        expect(actualResBb).toEqual(expectedResBb);
      }

      const chainCRna = evalKeys(ctx, id, 'rna');
      for (const a of rnaAtoms) {
        expect(chainCRna.has(a.key)).toBe(true);
        expect(evalKeys(ctx, id, 'dna').has(a.key)).toBe(false);
      }
      expectPolymerPartitionInvariants(ctx, id, obj.atoms);
    });
  });

  describe('AC2: modified nucleotide fixture (1EHZ tRNA with PSU, 5MC, ...)', () => {
    it('PSU and 5MC are outside hardcoded RNA_RESN but classified as RNA polymer via metadata', async () => {
      const obj = await loadObject(FIXTURES.modified.id, FIXTURES.modified.path);
      const ctx = contextFor([obj]);
      const id = obj.id;
      const psuAll = obj.atoms.filter((a) => a.resn === 'PSU');
      const fiveMcAll = obj.atoms.filter((a) => a.resn === '5MC');
      expect(psuAll.length).toBeGreaterThan(0);
      expect(fiveMcAll.length).toBeGreaterThan(0);

      for (const modAtoms of [psuAll, fiveMcAll]) {
        // Prove these residues hit the non-hardcoded-name path.
        for (const a of modAtoms) {
          expect(LEGACY_DNA_RESN.has(a.resn) || LEGACY_RNA_RESN.has(a.resn)).toBe(false);
          expect(a.isPolymer).toBe(true);
          expect(a.moleculeType).toBe(6);
          expect(a.chemCompType).toBe('rna linking');
          expect(polymerChemKindOf(a)).toBe('rna');
        }
      }

      // Focus on PSU residue 39: 12 sugar-phosphate backbone atoms, 8 base sidechain atoms.
      const psu39 = psuAll.filter((a) => a.resSeq === 39);
      expect(psu39.length).toBe(20);
      const psu39Keys = keysWhere(psu39, () => true);
      const backbone = evalKeys(ctx, id, 'backbone');
      const sidechain = evalKeys(ctx, id, 'sidechain');
      const expectedPsu39Bb = new Set(
        psu39.filter((a) => EXPECTED_RNA_BB.has(a.name)).map((a) => a.key),
      );
      const actualPsu39Bb = new Set(psu39.filter((a) => backbone.has(a.key)).map((a) => a.key));
      expect(actualPsu39Bb).toEqual(expectedPsu39Bb);
      expect(actualPsu39Bb.size).toBe(12);

      const psu39ScNames = psu39.filter((a) => !backbone.has(a.key)).map((a) => a.name).sort();
      expect(psu39ScNames).toEqual(['C2', 'C4', 'C5', 'C6', 'N1', 'N3', 'O2', 'O4']);
      for (const name of ['N1', 'C2', 'N3', 'C4', 'C5', 'C6', 'O2', 'O4']) {
        const atom = psu39.find((a) => a.name === name)!;
        expect(backbone.has(atom.key)).toBe(false);
        expect(sidechain.has(atom.key)).toBe(true);
      }

      // rna and nucleic cover every polymer atom (canonical + modified); dna none.
      const allPolymer = obj.atoms.filter((a) => a.isPolymer);
      expect(allPolymer.length).toBe(1652);
      expect(evalKeys(ctx, id, 'rna')).toEqual(keysWhere(allPolymer, () => true));
      expect(evalKeys(ctx, id, 'nucleic')).toEqual(keysWhere(allPolymer, () => true));
      expect(evalKeys(ctx, id, 'dna').size).toBe(0);
      for (const k of psu39Keys) expect(sidechain.has(k) !== backbone.has(k)).toBe(true);
      expectPolymerPartitionInvariants(ctx, id, obj.atoms);
    });

    it('modified DNA nucleotide metadata (5MC in a DNA chain, moleculeType=7) uses DNA 13-atom backbone without O2\'', () => {
      // Synthetic AtomRecord check for a hypothetical DNA-modified component name
      // outside DNA_RESN whose CCD type is dna linking.
      const a = makeAtom({ resn: '5MC', name: "O2'", moleculeType: 7, chemCompType: 'dna linking' });
      const c2 = makeAtom({ resn: '5MC', name: "C2'", moleculeType: 7, chemCompType: 'dna linking' });
      expect(polymerChemKindOf(a)).toBe('dna');
      expect(isBackboneAtom(a)).toBe(false);
      expect(isBackboneAtom(c2)).toBe(true);
    });
  });

  describe('AC3: O2\' treated consistently with polymer chemistry', () => {
    it('RNA O2\' in real fixtures is always backbone; DNA residues never contribute O2\' to backbone', async () => {
      const mixed = await loadObject(FIXTURES.mixed.id, FIXTURES.mixed.path);
      const dna = await loadObject(FIXTURES.dna.id, FIXTURES.dna.path);
      const ctx = contextFor([mixed, dna]);
      const rnaO2 = mixed.atoms.filter((a) => a.isPolymer && a.chain === 'C' && a.name === "O2'");
      expect(rnaO2.length).toBeGreaterThan(0);
      const mixedBb = evalKeys(ctx, mixed.id, 'backbone');
      for (const a of rnaO2) expect(mixedBb.has(a.key)).toBe(true);

      const dnaBb = evalKeys(ctx, dna.id, 'backbone');
      for (const k of dnaBb) expect(dna.byKey.get(k)!.name).not.toBe("O2'");
      // Essential deoxyribose sugar-phosphate atoms are backbone.
      for (const name of ['P', "C2'", "O3'", "O5'"]) {
        const present = dna.atoms.filter((a) => a.isPolymer && a.name === name);
        expect(present.length).toBeGreaterThan(0);
        for (const a of present) expect(dnaBb.has(a.key)).toBe(true);
      }
    });

    it('direct isBackboneAtom on synthetic AtomRecords with O2\' across DNA/RNA metadata', () => {
      expect(isBackboneAtom(makeAtom({ name: "O2'", moleculeType: 7 }))).toBe(false);
      expect(isBackboneAtom(makeAtom({ name: "O2'", moleculeType: 6 }))).toBe(true);
      expect(isBackboneAtom(makeAtom({ resn: 'UNK', name: "O2'", moleculeType: 7, chemCompType: 'dna linking' }))).toBe(false);
      expect(isBackboneAtom(makeAtom({ resn: 'PSU', name: "O2'", moleculeType: 6, chemCompType: 'rna linking' }))).toBe(true);
      expect(isBackboneAtom(makeAtom({ name: "O2'", isPolymer: false, moleculeType: 6 }))).toBe(false);
    });

    it('full pipeline: an O2\' atom injected into a DNA DA residue of 1BNA mmCIF is excluded from DNA backbone via loader metadata', async () => {
      const text = readFixture(FIXTURES.dna.path);
      const lines = text.split('\n');
      // Find a DA phosphorus row (unquoted atom name P at column index 3).
      const daPIdx = lines.findIndex((l) => {
        if (!l.startsWith('ATOM ')) return false;
        const parts = l.trim().split(/\s+/);
        return parts[5] === 'DA' && parts[3] === 'P';
      });
      expect(daPIdx).toBeGreaterThan(-1);
      const daP = lines[daPIdx]!.trim().split(/\s+/);
      const maxId = Math.max(...lines.filter((l) => l.startsWith('ATOM ') || l.startsWith('HETATM ')).map((l) => Number(l.trim().split(/\s+/)[1])));
      const o2 = [...daP];
      o2[1] = String(maxId + 1);
      o2[3] = '"O2\'"';
      o2[19] = '"O2\'"';
      o2[10] = (Number(o2[10]) + 1.4).toFixed(3);
      lines.splice(daPIdx + 1, 0, o2.join(' '));

      const loaded = await loadHeadlessStructure('dna-with-o2p', 'mmcif', lines.join('\n'));
      const { object } = createDomainObject({
        id: 'dna-with-o2p',
        name: 'dna-with-o2p',
        format: 'mmcif',
        sourceText: lines.join('\n'),
        info: { table: loaded.table, warnings: [], hasLigand: false, hasPlddt: false },
      });
      const o2Atom = object.atoms.find((a) => a.resSeq === Number(daP[16]) && a.chain === daP[18] && a.name === "O2'")!;
      expect(o2Atom).toBeDefined();
      expect(o2Atom.isPolymer).toBe(true);
      expect(o2Atom.moleculeType).toBe(7);
      expect(o2Atom.chemCompType).toBe('dna linking');

      const ctx = contextFor([object]);
      const bb = evalKeys(ctx, object.id, 'backbone');
      const sc = evalKeys(ctx, object.id, 'sidechain');
      expect(bb.has(o2Atom.key)).toBe(false);
      expect(sc.has(o2Atom.key)).toBe(true);
      const c2p = object.atoms.find((a) => a.residueKey === o2Atom.residueKey && a.name === "C2'")!;
      const c1p = object.atoms.find((a) => a.residueKey === o2Atom.residueKey && a.name === "C1'")!;
      expect(bb.has(c2p.key)).toBe(true);
      expect(bb.has(c1p.key)).toBe(true);
    });
  });

  describe('AC4: canonical nucleotides and mixed protein–nucleic complexes preserved', () => {
    it('legacy reference backbone rule equals new backbone on 1BNA DNA and full 1ZBI mixed complex (zero canonical regression)', async () => {
      const dna = await loadObject(FIXTURES.dna.id, FIXTURES.dna.path);
      const mixed = await loadObject(FIXTURES.mixed.id, FIXTURES.mixed.path);
      const ctx = contextFor([dna, mixed]);

      for (const obj of [dna, mixed]) {
        const legacy = keysWhere(obj.atoms, legacyBackboneAtom);
        expect(evalKeys(ctx, obj.id, 'backbone')).toEqual(legacy);
        expectPolymerPartitionInvariants(ctx, obj.id, obj.atoms);
      }

      // Mixed complex composition: protein chains A and B, RNA chain C, DNA chain D.
      const proteinAtoms = mixed.atoms.filter((a) => a.isPolymer && (a.chain === 'A' || a.chain === 'B'));
      expect(proteinAtoms.length).toBe(2199);
      expect(proteinAtoms.every((a) => a.moleculeType === 5 && polymerChemKindOf(a) === 'other')).toBe(true);
      expect(evalKeys(ctx, mixed.id, 'protein')).toEqual(keysWhere(proteinAtoms, () => true));
      expect(evalKeys(ctx, mixed.id, 'dna').size).toBe(246);
      expect(evalKeys(ctx, mixed.id, 'rna').size).toBe(249);

      const bb = evalKeys(ctx, mixed.id, 'backbone');
      // Protein CA atoms backbone, sugar C1' not protein backbone, protein sidechain not backbone.
      for (const a of proteinAtoms.filter((x) => x.name === 'CA')) expect(bb.has(a.key)).toBe(true);
      for (const a of proteinAtoms.filter((x) => x.name === 'CB')) expect(bb.has(a.key)).toBe(false);
      const mixedNucleicC1 = mixed.atoms.filter((a) => a.isPolymer && (a.chain === 'C' || a.chain === 'D') && a.name === "C1'");
      expect(mixedNucleicC1.length).toBeGreaterThan(0);
      for (const a of mixedNucleicC1) {
        expect(EXPECTED_PROTEIN_BB.has(a.name)).toBe(false);
        expect(bb.has(a.key)).toBe(true);
      }
      for (const rk of new Set(proteinAtoms.map((a) => a.residueKey))) {
        const resAtoms = proteinAtoms.filter((a) => a.residueKey === rk);
        const expected = keysWhere(resAtoms, (a) => EXPECTED_PROTEIN_BB.has(a.name));
        const actual = new Set(resAtoms.filter((a) => bb.has(a.key)).map((a) => a.key));
        expect(actual).toEqual(expected);
      }
    });

    it('isPolymer=false gates backbone/nucleic/dna/rna even when resn is DA or A and metadata says DNA/RNA', () => {
      const nonPoly = [
        makeAtom({ resn: 'DA', name: 'P', isPolymer: false, moleculeType: 7, chemCompType: 'dna linking' }),
        makeAtom({ resn: 'A', name: "O2'", isPolymer: false, moleculeType: 6, chemCompType: 'rna linking' }),
      ];
      const obj = {
        id: 'nonpoly',
        name: 'nonpoly',
        format: 'mmcif' as const,
        sourceText: '',
        revision: 1,
        atoms: nonPoly,
        byKey: new Map(nonPoly.map((a) => [a.key, a])),
        bonds: [],
        chains: ['A'],
        residueCount: 2,
        hasLigand: false,
        hasPlddt: false,
        ligandInstances: [],
      };
      const ctx = contextFor([obj]);
      for (const expr of ['backbone', 'sidechain', 'nucleic', 'dna', 'rna']) {
        expect(evalKeys(ctx, obj.id, expr).size).toBe(0);
      }
    });

    it('pure PDB fallback leaves metadata undefined and preserves legacy backbone/dna/rna behavior', () => {
      // Synthetic PDB ATOM records for DNA (DA) and RNA (A) plus protein ALA.
      const pdbLines = [
        ['ATOM', '1', 'P', 'DA', 'D', '1', '1.000', '2.000', '3.000', 'C'],
        ['ATOM', '2', "C1'", 'DA', 'D', '1', '2.000', '2.000', '3.000', 'C'],
        ['ATOM', '3', "C2'", 'DA', 'D', '1', '2.000', '3.000', '3.000', 'C'],
        ['ATOM', '4', 'P', 'A', 'R', '2', '5.000', '2.000', '3.000', 'C'],
        ['ATOM', '5', "O2'", 'A', 'R', '2', '5.000', '3.000', '3.000', 'O'],
        ['ATOM', '6', 'N', 'ALA', 'A', '3', '9.000', '2.000', '3.000', 'N'],
        ['ATOM', '7', 'CA', 'ALA', 'A', '3', '10.000', '2.000', '3.000', 'C'],
      ].map(([rec, serial, name, resn, chain, resSeq, x, y, z, elem]) => {
        const nameField = name!.length < 4 ? ` ${name!.padEnd(3)}` : name!.padEnd(4);
        const coord = (v: string) => Number(v).toFixed(3).padStart(8);
        return (
          rec!.padEnd(6) +
          serial!.padStart(5) +
          ' ' +
          nameField +
          ' ' +
          resn!.padStart(3) +
          ' ' +
          chain +
          resSeq!.padStart(4) +
          ' ' +
          '   ' +
          coord(x!) +
          coord(y!) +
          coord(z!) +
          '  1.00  0.00' +
          '      ' +
          '    ' +
          elem!.padStart(2)
        );
      }).join('\n');

      const fallback = parsePdbStructureFallback(pdbLines, 'pdb-fb');
      expect(fallback.table.atoms.length).toBe(7);
      for (const a of fallback.table.atoms) {
        expect(a.moleculeType).toBeUndefined();
        expect(a.chemCompType).toBeUndefined();
      }
      const ctx = contextFor([{
        id: 'pdb-fb',
        name: 'pdb-fb',
        format: 'pdb',
        sourceText: pdbLines,
        revision: 1,
        atoms: fallback.table.atoms,
        byKey: fallback.table.byKey,
        bonds: fallback.table.bonds,
        chains: fallback.table.chains,
        residueCount: fallback.table.residueCount,
        hasLigand: false,
        hasPlddt: false,
        ligandInstances: [],
      }]);
      const bb = evalKeys(ctx, 'pdb-fb', 'backbone');
      expect(bb).toEqual(keysWhere(fallback.table.atoms, legacyBackboneAtom));
      expect(evalKeys(ctx, 'pdb-fb', 'dna').size).toBe(3);
      expect(evalKeys(ctx, 'pdb-fb', 'rna').size).toBe(2);
      expect(polymerChemKindOf(fallback.table.atoms.find((a) => a.resn === 'DA')!)).toBe('dna');
    });
  });

  describe('polymerChemKindOf evidence priority and conflict rules', () => {
    it('follows documented priority chemCompType > moleculeType > name fallback (moleculeType undefined/0/1 only)', () => {
      // chemCompType wins over conflicting moleculeType.
      expect(polymerChemKindOf(makeAtom({ name: 'X', chemCompType: 'rna linking', moleculeType: 7 }))).toBe('rna');
      expect(polymerChemKindOf(makeAtom({ name: 'X', chemCompType: 'DNA Linking ', moleculeType: 6 }))).toBe('dna');
      expect(polymerChemKindOf(makeAtom({ name: 'X', chemCompType: 'l-rna linking' }))).toBe('rna');
      expect(polymerChemKindOf(makeAtom({ name: 'X', chemCompType: 'dna oh 5 prime terminus' }))).toBe('dna');
      // moleculeType 7/6 when chemCompType missing or non-nucleic.
      expect(polymerChemKindOf(makeAtom({ resn: 'UNK', name: 'X', moleculeType: 7 }))).toBe('dna');
      expect(polymerChemKindOf(makeAtom({ resn: 'UNK', name: 'X', moleculeType: 6, chemCompType: 'non-polymer' }))).toBe('rna');
      // Known non-nucleic moleculeType blocks residue-name guessing.
      expect(polymerChemKindOf(makeAtom({ resn: 'A', name: 'X', moleculeType: 5, chemCompType: undefined }))).toBe('other');
      expect(polymerChemKindOf(makeAtom({ resn: 'DA', name: 'X', moleculeType: 2 }))).toBe('other');
      // moleculeType undefined / 0 Unknown / 1 Other allow name-set fallback.
      expect(polymerChemKindOf(makeAtom({ resn: 'DA', name: 'X' }))).toBe('dna');
      expect(polymerChemKindOf(makeAtom({ resn: 'DI', name: 'X', moleculeType: 0 }))).toBe('dna');
      expect(polymerChemKindOf(makeAtom({ resn: 'A', name: 'X', moleculeType: 1 }))).toBe('rna');
      // Name fallback cannot recognize PSU without metadata; legacy resn names stay unchanged.
      expect(polymerChemKindOf(makeAtom({ resn: 'PSU', name: 'X' }))).toBe('other');
      expect(polymerChemKindOf(makeAtom({ resn: 'URA', name: 'X' }))).toBe('rna');
    });
  });

  describe('metadata round-trip through finalizeAtoms, transforms and project persistence', () => {
    const baseRaw: RawAtom = {
      id: 1,
      chain: ' A ',
      resSeq: 5,
      insCode: '',
      resn: 'PSU',
      name: "O2'",
      altloc: '.',
      elem: 'O',
      x: 1,
      y: 2,
      z: 3,
      isPolymer: true,
      isSolvent: false,
      segi: 'A',
      labelAsymId: 'A',
      ss: 'L',
    };

    it('finalizeAtoms passes moleculeType/chemCompType conditionally and preserves segi/labelAsymId/chain', () => {
      const withMeta = finalizeAtoms('o', [{ ...baseRaw, moleculeType: 6, chemCompType: 'rna linking' }]).atoms[0]!;
      expect(withMeta.moleculeType).toBe(6);
      expect(withMeta.chemCompType).toBe('rna linking');
      expect(withMeta.segi).toBe('A');
      expect(withMeta.labelAsymId).toBe('A');
      expect(withMeta.chain).toBe('A');

      const withoutMeta = finalizeAtoms('o', [baseRaw]).atoms[0]!;
      expect('moleculeType' in withoutMeta).toBe(false);
      expect('chemCompType' in withoutMeta).toBe(false);

      const moved = applyTransformToAtoms([withMeta], { rotation: [0, 1, 0, -1, 0, 0, 0, 0, 1], translation: [5, 0, 0] });
      expect(moved[0]!.moleculeType).toBe(6);
      expect(moved[0]!.chemCompType).toBe('rna linking');
      expect(identityTransform().translation).toEqual([0, 0, 0]);
    });

    it('project serialization + source reload + buildDomainFromProject preserves chemistry metadata and selections', async () => {
      const obj = await loadObject('persist-1ehz', FIXTURES.modified.path);
      const state = emptyDomain();
      state.objects.push(obj);
      const profile = parseProjectJson(JSON.stringify({
        format: 'molstudio-project',
        schemaVersion: 1,
        projectName: 'seed',
        objects: [],
        selections: [],
        measurements: [],
        results: [],
        overlays: [],
      })).profile;

      // Include a superpose transform to exercise buildDomainFromProject's atom-copy branch.
      const saved = serializeProject(state, { profile });
      const objData = saved.objects.find((o) => o.id === obj.id)!;
      objData.superpose = {
        transform: { rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], translation: [2, 0, 0] },
        algorithm: 'horn-kabsch+sequence',
        algorithmVersion: '1.0.0',
        method: 'sequence',
        fitAtoms: 'backbone',
        referenceId: obj.id,
        referenceName: obj.name,
        pairCount: 10,
        rmsdBefore: 1,
        rmsdAfter: 0.5,
        alignedResidues: 10,
      };

      const parsed = parseProjectJson(JSON.stringify(saved));
      // Reload sourceText through Mol* headless loader (same as session openProject).
      const reloadedHeadless = await loadHeadlessStructure(obj.id, 'mmcif', parsed.objects[0]!.sourceText);
      const { object: reloadedObj } = createDomainObject({
        id: obj.id,
        name: obj.name,
        format: 'mmcif',
        sourceText: parsed.objects[0]!.sourceText,
        info: { table: reloadedHeadless.table, warnings: [], hasLigand: true, hasPlddt: false },
      });
      const built = buildDomainFromProject(parsed, [reloadedObj]);
      const restored = built.state.objects[0]!;
      expect(restored.atoms.length).toBe(obj.atoms.length);
      const origByKey = obj.byKey;
      for (const a of restored.atoms) {
        const orig = origByKey.get(a.key)!;
        expect(a.moleculeType).toBe(orig.moleculeType);
        expect(a.chemCompType).toBe(orig.chemCompType);
      }
      const origCtx = contextFor([obj]);
      const restoredCtx = contextFor([restored]);
      for (const expr of ['backbone', 'sidechain', 'nucleic', 'dna', 'rna']) {
        expect(evalKeys(restoredCtx, restored.id, expr)).toEqual(evalKeys(origCtx, obj.id, expr));
      }
    });
  });
});
