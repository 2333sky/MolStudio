import { describe, expect, it, vi } from 'vitest';
import { applyThemeColors } from '@/tools/colorThemes';
import { computeHydrogens } from '@/tools/hydrogens';
import { safeCsvCell } from '@/tools/csv';
import { inferCovalentBondPairs } from '@/domain/bonds';
import { mergePdbAnnotations, parsePdbText } from '@/domain/pdb';
import { addHydrogensToSource } from '@/domain/sourceTransform';
import { describeInteractionThresholds, loadHeadlessStructure } from '@/engine/molstarCore';
import {
  canSerializeToPdb,
  serializeAtomsToMmcif,
  serializeAtomsToPdb,
} from '@/commands/handlers/pymolOps';
import { buildActionFindModifyNodes } from '@/components/object-panel/actionMenuTree';
import { finalizeAtoms, type AtomBond, type AtomRecord } from '@/domain/atoms';
import { emptyDomain } from '@/domain/state';
import { StudioSession } from '@/stores/session';

const fileIoMocks = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
vi.mock('@/app/fileIo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/fileIo')>()),
  downloadBlob: fileIoMocks.downloadBlob,
}));

function mkAtom(partial: Partial<AtomRecord> & { name: string; elem: string; x: number; y: number; z: number }): AtomRecord {
  const chain = partial.chain ?? 'A';
  const resi = partial.resi ?? '1';
  const resn = partial.resn ?? 'ALA';
  const base: AtomRecord = {
    key: `${chain}:${resi}:${resn}:${partial.name}`,
    objectId: 'obj',
    id: 1,
    chain,
    resi,
    resSeq: Number.parseInt(resi, 10) || 1,
    insCode: '',
    resn,
    name: partial.name,
    altloc: '',
    elem: partial.elem,
    x: partial.x,
    y: partial.y,
    z: partial.z,
    isPolymer: true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: partial.elem === 'H' || partial.elem === 'D',
    residueKey: `${chain}|${resi}`,
    bfactor: 20,
    occupancy: 1,
    segi: '',
    ss: '',
  };
  return { ...base, ...partial };
}

const MINI_COMPLEX_PDB = [
  'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
  'ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 20.00           C',
  'ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00 20.00           C',
  'ATOM      4  O   ALA A   1       1.251   2.390   0.000  1.00 20.00           O',
  'ATOM      5  CB  ALA A   1       1.986  -0.760   1.210  1.00 20.00           C',
  'ATOM      6  N   PHE A   2       3.320   1.520   0.000  1.00 20.00           N',
  'ATOM      7  CA  PHE A   2       3.960   2.830   0.000  1.00 20.00           C',
  'ATOM      8  C   PHE A   2       5.480   2.760   0.000  1.00 20.00           C',
  'ATOM      9  O   PHE A   2       6.080   1.690   0.000  1.00 20.00           O',
  'ATOM     10  CB  PHE A   2       3.480   3.650   1.200  1.00 20.00           C',
  'ATOM     11  CG  PHE A   2       3.980   5.050   1.200  1.00 20.00           C',
  'ATOM     12  CD1 PHE A   2       5.340   5.350   1.200  1.00 20.00           C',
  'ATOM     13  CD2 PHE A   2       3.080   6.110   1.200  1.00 20.00           C',
  'HETATM   14  C1  LIG A 101      10.000  10.000  10.000  1.00 30.00           C',
  'HETATM   15  O1  LIG A 101      11.200  10.000  10.000  1.00 30.00           O',
  'HETATM   16  ZN  ZN  A 201      15.000  15.000  15.000  1.00 15.00          ZN',
  'HETATM   17  O   HOH A 301      20.000  20.000  20.000  1.00 40.00           O',
  'END',
].join('\n');

describe('P0 scientific & security regression fixes', () => {
  it('P0-1: color ss colors normalized beta-strands (S) amber rather than gray', () => {
    const state = emptyDomain();
    const table = finalizeAtoms('obj', [
      { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'H' },
      { chain: 'A', resSeq: 2, insCode: '', resn: 'VAL', name: 'CA', altloc: '', elem: 'C', x: 3.8, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'S' },
      { chain: 'A', resSeq: 3, insCode: '', resn: 'GLY', name: 'CA', altloc: '', elem: 'C', x: 7.6, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: '' },
    ]);
    state.objects.push({
      id: 'obj', name: 'obj', format: 'pdb', sourceText: '', revision: 1,
      atoms: table.atoms, byKey: table.byKey, chains: table.chains, residueCount: table.residueCount,
      bonds: table.bonds, hasLigand: false, hasPlddt: false, ligandInstances: [],
    });
    const target = new Map([['obj', new Set(table.atoms.map((a) => a.key))]]);
    applyThemeColors(state, target, 'ss');
    const colors = state.colors.get('obj')!;
    expect(colors.get('A:1:ALA:CA')).toBe('#e11d48');
    expect(colors.get('A:2:VAL:CA')).toBe('#f59e0b');
    expect(colors.get('A:3:GLY:CA')).toBe('#94a3b8');
  });

  it('P0-2: h_add never adds hydrogens to quaternary PHE/TYR CG and writes solvent H as HETATM', () => {
    const cb = mkAtom({ resn: 'PHE', name: 'CB', elem: 'C', x: 0, y: 0, z: 0 });
    const cg = mkAtom({ resn: 'PHE', name: 'CG', elem: 'C', x: 1.5, y: 0, z: 0 });
    const cd1 = mkAtom({ resn: 'PHE', name: 'CD1', elem: 'C', x: 2.2, y: 1.2, z: 0 });
    const cd2 = mkAtom({ resn: 'PHE', name: 'CD2', elem: 'C', x: 2.2, y: -1.2, z: 0 });
    const bonds: AtomBond[] = [
      { a: cb.key, b: cg.key, order: 1 },
      { a: cg.key, b: cd1.key, order: 1.5, aromatic: true },
      { a: cg.key, b: cd2.key, order: 1.5, aromatic: true },
    ];
    const placed = computeHydrogens([cb, cg, cd1, cd2], bonds);
    expect(placed.filter((h) => h.parentKey === cg.key)).toHaveLength(0);

    // Amide ND2 uses PDB v3 numbering (HD21, HD22).
    const cgAsn = mkAtom({ resn: 'ASN', name: 'CG', elem: 'C', x: 0, y: 0, z: 0 });
    const nd2 = mkAtom({ resn: 'ASN', name: 'ND2', elem: 'N', x: 1.33, y: 0, z: 0 });
    const asnH = computeHydrogens([cgAsn, nd2], [{ a: cgAsn.key, b: nd2.key, order: 1 }]);
    expect(asnH.filter((h) => h.parentKey === nd2.key).map((h) => h.name)).toEqual(['HD21', 'HD22']);

    // Water hydrogens are serialized as HETATM in PDB.
    const waterPdb = 'HETATM    1  O   HOH A   1       0.000   0.000   0.000  1.00 20.00           O\nEND\n';
    const waterH = computeHydrogens(
      [mkAtom({ resn: 'HOH', name: 'O', elem: 'O', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: true })],
      [],
    );
    const rewritten = addHydrogensToSource('pdb', waterPdb, waterH);
    const hLines = rewritten.text.split('\n').filter((l) => l.includes(' H1 ') || l.includes(' H2 '));
    expect(hLines).toHaveLength(2);
    for (const line of hLines) expect(line.startsWith('HETATM')).toBe(true);
  });

  it('P0-3: Mol* NCI providers cap distanceMax at min(cutoff, defaultMax) instead of inflating', () => {
    const thresholds = new Map(describeInteractionThresholds(10).map((t) => [t.provider, t.distanceMax]));
    expect(thresholds.get('hydrogen-bonds')).toBe(3.5);
    expect(thresholds.get('metal-coordination')).toBe(3);
    expect(thresholds.get('hydrophobic')).toBe(4);
    expect(thresholds.get('halogen-bonds')).toBe(4);
  });

  it('P0-4: mergePdbAnnotations preserves Mol* DSSP secondary structure when PDB has no HELIX/SHEET', () => {
    const precheck = parsePdbText(MINI_COMPLEX_PDB);
    expect(precheck.ssByResidue.size).toBe(0);
    const merged = mergePdbAnnotations(
      [{ chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'H', segi: 'A' }],
      precheck,
    );
    expect(merged[0]!.ss).toBe('H');
    expect(merged[0]!.segi).toBe('');
  });

  it('P0-5: inferCovalentBondPairs excludes conflicting altlocs and supports deuterium D', () => {
    const pairs = inferCovalentBondPairs([
      { x: 0, y: 0, z: 0, elem: 'C', chain: 'A', resSeq: 1, insCode: '', name: 'CB', altloc: 'A' },
      { x: 1.5, y: 0, z: 0, elem: 'C', chain: 'A', resSeq: 1, insCode: '', name: 'CG', altloc: 'B' },
      { x: 1.0, y: 0, z: 0, elem: 'D', chain: 'A', resSeq: 1, insCode: '', name: 'DB', altloc: 'A' },
    ]);
    // CB(A)-CG(B) must NOT bond; CB(A)-DB(A) MUST bond.
    expect(pairs).toEqual([{ a: 0, b: 2 }]);
  });

  it('P0-6: safeCsvCell neutralizes spreadsheet formulas while preserving negative numbers', () => {
    expect(safeCsvCell('=cmd|calc')).toBe("'=cmd|calc");
    expect(safeCsvCell(' =HYPERLINK("http://evil")')).toBe(`"' =HYPERLINK(""http://evil"")"`);
    expect(safeCsvCell('\t+1+1')).toBe("'\t+1+1");
    expect(safeCsvCell('+1+1')).toBe("'+1+1");
    expect(safeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(safeCsvCell('-cmd|calc')).toBe("'-cmd|calc");
    expect(safeCsvCell(-12.34)).toBe('-12.34');
    expect(safeCsvCell('-12.34')).toBe('-12.34');
  });

  it('P1-5: mergePdbAnnotations preserves Mol* DSSP on unannotated chains in partially annotated PDBs', () => {
    const partialPdb = [
      'HELIX    1   1 ALA A    1  ALA A    5  1                                   5',
      'ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C',
      'ATOM      2  CA  ALA B   1      10.000   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n');
    const precheck = parsePdbText(partialPdb);
    const merged = mergePdbAnnotations(
      [
        { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'S' },
        { chain: 'B', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 10, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'S' },
      ],
      precheck,
    );
    // Chain A uses PDB HELIX record ('H'); Chain B has no PDB records so keeps Mol* DSSP ('S').
    expect(merged[0]!.ss).toBe('H');
    expect(merged[1]!.ss).toBe('S');
  });

  it('P1-6: mergePdbAnnotations judges annotations per residue within one chain and distinguishes coil from missing', () => {
    const fixedLine = (fields: Array<[number, string]>): string => {
      const chars = Array.from({ length: 80 }, () => ' ');
      for (const [start, value] of fields) {
        for (let i = 0; i < value.length; i++) chars[start + i] = value[i]!;
      }
      return chars.join('');
    };
    const atomRow = (serial: number, resn: string, resSeq: number, segi = ''): string =>
      fixedLine([
        [0, 'ATOM  '],
        [6, String(serial).padStart(5)],
        [12, 'CA  '],
        [17, resn.padStart(3)],
        [21, 'A'],
        [22, String(resSeq).padStart(4)],
        [30, (serial * 3.8).toFixed(3).padStart(8)],
        [38, '   0.000'],
        [46, '   0.000'],
        [54, '  1.00'],
        [60, ' 20.00'],
        ...(segi ? ([[72, segi]] as Array<[number, string]>) : []),
        [76, ' C'],
      ]);
    const partialChainPdb = [
      fixedLine([[0, 'HELIX '], [19, 'A'], [21, '   1'], [31, 'A'], [33, '   2']]),
      fixedLine([[0, 'SHEET '], [21, 'A'], [22, '  10'], [32, 'A'], [33, '  11']]),
      atomRow(1, 'ALA', 1, 'SEG1'),
      atomRow(2, 'ALA', 2),
      atomRow(3, 'ALA', 3),
      atomRow(4, 'ALA', 4),
      atomRow(5, 'ALA', 5),
      atomRow(6, 'ALA', 6),
      atomRow(7, 'THR', 10),
      atomRow(8, 'VAL', 11),
      'END',
    ].join('\n');
    const precheck = parsePdbText(partialChainPdb);
    expect(precheck.ssByResidue.get('A|1')).toBe('H');
    expect(precheck.ssByResidue.get('A|2')).toBe('H');
    expect(precheck.ssByResidue.get('A|10')).toBe('S');
    expect(precheck.ssByResidue.get('A|11')).toBe('S');
    // Unannotated residues on chain A must be ABSENT (undefined), not filled with '' or 'L'.
    for (const resSeq of [3, 4, 5, 6]) {
      expect(precheck.ssByResidue.has(`A|${resSeq}`)).toBe(false);
      expect(precheck.ssByResidue.get(`A|${resSeq}`)).toBeUndefined();
    }

    const raw = [
      { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'L', id: 1 },
      { chain: 'A', resSeq: 2, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 3.8, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'S', id: 2 },
      { chain: 'A', resSeq: 3, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 7.6, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'H', id: 3 },
      { chain: 'A', resSeq: 4, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 11.4, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'S', id: 4 },
      { chain: 'A', resSeq: 5, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 15.2, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'L', id: 5 },
      { chain: 'A', resSeq: 6, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 19, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: '', id: 6 },
      { chain: 'A', resSeq: 10, insCode: '', resn: 'THR', name: 'CA', altloc: '', elem: 'C', x: 34, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'H', id: 7 },
      { chain: 'A', resSeq: 11, insCode: '', resn: 'VAL', name: 'CA', altloc: '', elem: 'C', x: 38, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: '', id: 8 },
    ];

    const merged = mergePdbAnnotations(raw, precheck);
    expect(merged.map((m) => m.ss)).toEqual(['H', 'H', 'H', 'S', 'L', '', 'S', 'S']);
    expect(merged[0]!.segi).toBe('SEG1'); // SEGID merge still works alongside per-residue SS
    expect(merged[2]!.segi).toBe('');

    // Explicit coil ('L') or explicit '' in the map overrides atom.ss; absent keys do not.
    const withExplicitCoil = {
      ...precheck,
      ssByResidue: new Map(precheck.ssByResidue).set('A|3', 'L').set('A|4', ''),
    };
    const mergedExplicit = mergePdbAnnotations(raw, withExplicitCoil);
    expect(mergedExplicit[2]!.ss).toBe('L'); // explicit coil overrides DSSP 'H'
    expect(mergedExplicit[3]!.ss).toBe(''); // explicit '' entry overrides DSSP 'S'
    expect(mergedExplicit[4]!.ss).toBe('L'); // still missing from map -> keeps atom.ss 'L'
  });
});

describe('PDB serial/resSeq limits and mmCIF export (P2-4)', () => {
  it('refuses serials >99999 and out-of-range resSeq with an explicit mmCIF hint instead of wrapping/truncating', () => {
    const base = mkAtom({ name: 'CA', elem: 'C', x: 1, y: 2, z: 3 });
    // Distinct projected PDB identities (chain x resSeq) so uniqueness check does not reject them.
    const mkMany = (n: number) =>
      Array.from({ length: n }, (_, i) => {
        const resSeq = (i % 1100) - 500;
        return {
          ...base,
          key: `K${i}`,
          id: i + 1,
          chain: String.fromCharCode(33 + Math.floor(i / 1100)),
          resSeq,
          resi: String(resSeq),
          residueKey: `${String.fromCharCode(33 + Math.floor(i / 1100))}|${resSeq}`,
        };
      });

    expect(canSerializeToPdb(mkMany(99999))).toBe(true);
    const okLines = serializeAtomsToPdb(mkMany(99999)).split('\n').filter((l) => l.startsWith('ATOM  '));
    expect(okLines).toHaveLength(99999);
    expect(okLines[0]!.slice(6, 11)).toBe('    1');
    expect(okLines[99998]!.slice(6, 11)).toBe('99999');
    expect(new Set(okLines.map((l) => l.slice(6, 11))).size).toBe(99999);

    expect(canSerializeToPdb(mkMany(100000))).toBe(false);
    expect(() => serializeAtomsToPdb(mkMany(100000))).toThrow(
      /PDB format supports at most 99999 atom serials \(got 100000\).*Use mmCIF instead \(save <name>\.cif\)/,
    );

    for (const resSeq of [10000, -1000]) {
      const atoms = [{ ...base, resSeq }];
      expect(canSerializeToPdb(atoms)).toBe(false);
      expect(() => serializeAtomsToPdb(atoms)).toThrow(/outside \[-999, 9999\].*Use mmCIF instead/);
    }
    const boundary = serializeAtomsToPdb([
      { ...base, key: 'lo', resSeq: -999, resi: '-999' },
      { ...base, key: 'hi', resSeq: 9999, resi: '9999' },
    ]).split('\n').filter((l) => l.startsWith('ATOM  '));
    expect(boundary.map((l) => l.slice(22, 26))).toEqual(['-999', '9999']);
  });

  it('serializes mmCIF (_atom_site + _struct_conn) and round-trips coordinates, bonds and special bond orders', async () => {
    const src = await loadHeadlessStructure('mini', 'pdb', MINI_COMPLEX_PDB.replace('15.000  15.000  15.000', '13.200  10.000  10.000'));
    const bonds: AtomBond[] = [
      ...src.table.bonds,
      { a: 'A:101:LIG:C1', b: 'A:101:LIG:O1', order: 2 },
      { a: 'A:101:LIG:O1', b: 'A:201:ZN:ZN', order: 1 },
    ];
    const cif = serializeAtomsToMmcif(src.table.atoms, bonds);
    expect(cif.startsWith('data_MolStudio\n')).toBe(true);
    expect(cif).toContain('_atom_site.auth_seq_id');
    expect(cif).toContain('_struct_conn.conn_type_id');

    const re = await loadHeadlessStructure('mini-cif', 'mmcif', cif);
    expect(re.table.atoms.length).toBe(src.table.atoms.length);
    for (const a of src.table.atoms) {
      const b = re.table.byKey.get(a.key);
      expect(b, a.key).toBeDefined();
      expect(Math.hypot(a.x - b!.x, a.y - b!.y, a.z - b!.z)).toBeLessThan(1e-3);
      expect(b!.isPolymer).toBe(a.isPolymer);
      expect(b!.isSolvent).toBe(a.isSolvent);
      expect(b!.elem).toBe(a.elem);
    }
    const pairSet = (list: ReadonlyArray<AtomBond>) =>
      new Set(list.map((b) => (b.a < b.b ? `${b.a}|${b.b}` : `${b.b}|${b.a}`)));
    expect(pairSet(re.table.bonds)).toEqual(pairSet(bonds));
    const c1o1 = re.table.bonds.find(
      (b) =>
        (b.a === 'A:101:LIG:C1' && b.b === 'A:101:LIG:O1') ||
        (b.a === 'A:101:LIG:O1' && b.b === 'A:101:LIG:C1'),
    );
    expect(c1o1?.order).toBe(2);
  });

  it('round-trips high resSeq (>9999) and insertion codes losslessly via mmCIF', async () => {
    const table = finalizeAtoms('hi', [
      { chain: 'A', resSeq: 10550, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { chain: 'A', resSeq: 10551, insCode: 'B', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 3.8, y: 0, z: 0, isPolymer: true, isSolvent: false },
    ]);
    expect(canSerializeToPdb(table.atoms)).toBe(false);
    const re = await loadHeadlessStructure('hi-cif', 'mmcif', serializeAtomsToMmcif(table.atoms, table.bonds));
    expect(re.table.atoms.map((a) => [a.key, a.resSeq, a.insCode])).toEqual([
      ['A:10550:ALA:CA', 10550, ''],
      ['A:10551B:ALA:CA', 10551, 'B'],
    ]);
  });

  it('save downloads .cif/.mmcif as mmCIF (without appending .pdb) and .pdb/extensionless as PDB', async () => {
    const session = new StudioSession();
    await session.openPdbText(MINI_COMPLEX_PDB, 'mini');
    fileIoMocks.downloadBlob.mockClear();
    vi.stubGlobal('document', {});
    try {
      const cifRes = await session.executeCommand('save out.cif');
      expect(cifRes.status).toBe('ok');
      expect(cifRes.message).toBe('Saved 17 atoms to out.cif (mmCIF, current coordinates).');
      const mmcifRes = await session.executeCommand('save out.mmcif');
      expect(mmcifRes.status).toBe('ok');
      expect(mmcifRes.message).toContain('to out.mmcif (mmCIF,');
      const pdbRes = await session.executeCommand('save plain');
      expect(pdbRes.status).toBe('ok');
      expect(pdbRes.message).toContain('to plain.pdb (PDB with CONECT,');

      expect(fileIoMocks.downloadBlob.mock.calls.map((c) => c[0])).toEqual(['out.cif', 'out.mmcif', 'plain.pdb']);
      const [, cifBlob] = fileIoMocks.downloadBlob.mock.calls[0] as [string, Blob];
      expect(cifBlob.type).toContain('chemical/x-cif');
      expect(await cifBlob.text()).toContain('_atom_site.Cartn_x');
      const [, pdbBlob] = fileIoMocks.downloadBlob.mock.calls[2] as [string, Blob];
      expect(pdbBlob.type).toContain('chemical/x-pdb');
      expect(await pdbBlob.text()).toContain('ATOM  ');
    } finally {
      vi.unstubAllGlobals();
      fileIoMocks.downloadBlob.mockClear();
    }
  });

  it('routes >99999-atom create/remove/save round-trips through mmCIF (or rejects PDB) without serial/key loss', async () => {
    const names = ['N', 'CA', 'C', 'O', 'CB'];
    const lines: string[] = [];
    let count = 0;
    // 100,050 chemically unique (chain, resSeq, name) atoms across chains A..Y, resSeq 1..1000.
    for (let c = 0; c < 25 && count < 100050; c++) {
      const chain = String.fromCharCode(65 + c);
      for (let r = 1; r <= 1000 && count < 100050; r++) {
        for (let j = 0; j < names.length && count < 100050; j++) {
          const serial = (count % 99999) + 1; // input PDB serial column wraps; identity is (chain,resSeq,name)
          const x = c * 100 + j * 1.4;
          const y = r * 3.8;
          lines.push(
            `ATOM  ${String(serial).padStart(5)} ${names[j]!.padEnd(4)} ALA ${chain}${String(r).padStart(4)}    ` +
              `${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${(0).toFixed(3).padStart(8)}  1.00 20.00           C`,
          );
          count++;
        }
      }
    }
    lines.push('END');

    const session = new StudioSession();
    await session.openPdbText(`${lines.join('\n')}\n`, 'big');
    expect(session.getView().objects[0]!.atomCount).toBe(100050);

    const bigObj = (session as any).domain.objects[0];
    const origKeys = new Set<string>(bigObj.atoms.map((a: AtomRecord) => a.key));
    expect(origKeys.size).toBe(100050);
    const bn = bigObj.atoms.find((a: AtomRecord) => a.chain === 'A' && a.resSeq === 1 && a.name === 'N') as AtomRecord;
    const bca = bigObj.atoms.find((a: AtomRecord) => a.chain === 'A' && a.resSeq === 1 && a.name === 'CA') as AtomRecord;
    bigObj.bonds.push({ a: bn.key, b: bca.key, order: 2 });

    // Direct PDB save is refused with a clear mmCIF hint; mmCIF save succeeds.
    const savePdb = await session.executeCommand('save huge.pdb');
    expect(savePdb.status).toBe('error');
    expect(savePdb.message).toContain('99999');
    expect(savePdb.message).toContain('Use mmCIF instead');
    const saveCif = await session.executeCommand('save huge.cif');
    expect(saveCif.status).toBe('ok');
    expect(saveCif.message).toBe('Saved 100050 atoms to huge.cif (mmCIF, current coordinates).');

    // Internal create round-trip must switch to mmCIF and preserve all 100,050 atom keys + explicit bond order.
    const createRes = await session.executeCommand('create bigcopy, all');
    expect(createRes.status).toBe('ok');
    const domainAfterCreate = (session as any).domain;
    const copyObj = domainAfterCreate.objects.find((o: any) => o.name === 'bigcopy');
    expect(copyObj.format).toBe('mmcif');
    expect(copyObj.atoms.length).toBe(100050);
    expect(copyObj.byKey.size).toBe(100050);
    for (const k of origKeys) expect(copyObj.byKey.has(k)).toBe(true);
    const preservedOrder2 = copyObj.bonds.find(
      (b: AtomBond) => (b.a === bn.key && b.b === bca.key) || (b.a === bca.key && b.b === bn.key),
    );
    expect(preservedOrder2?.order).toBe(2);

    // remove keeping 100,045 atoms (>99999) must also round-trip via mmCIF and drop only selected atoms.
    // Chain U holds the trailing 50 atoms (resSeq 1..10), so chain U & resi 1 is exactly 5 atoms.
    const removeRes = await session.executeCommand('remove bigcopy and chain U and resi 1');
    expect(removeRes.status).toBe('ok');
    expect(removeRes.message).toContain('Removed 5 atoms');
    const copyAfterRemove = (session as any).domain.objects.find((o: any) => o.name === 'bigcopy');
    expect(copyAfterRemove.format).toBe('mmcif');
    expect(copyAfterRemove.atoms.length).toBe(100045);
    expect(copyAfterRemove.byKey.size).toBe(100045);
    for (const k of origKeys) {
      const a = bigObj.byKey.get(k) as AtomRecord;
      const shouldRemain = !(a.chain === 'U' && a.resSeq === 1);
      expect(copyAfterRemove.byKey.has(k)).toBe(shouldRemain);
    }
  }, 60000);
});

describe('P2 PyMOL selectors, commands, and A-menu Find/Modify', () => {
  it('supports backbone, sidechain, hetatm, inorganic, metals, and bymolecule selectors', async () => {
    const session = new StudioSession();
    await session.openPdbText(MINI_COMPLEX_PDB, 'mini');
    expect(session.getSelectionPreview('backbone').atomCount).toBe(8);
    expect(session.getSelectionPreview('sidechain').atomCount).toBe(5);
    expect(session.getSelectionPreview('hetatm').atomCount).toBe(4);
    expect(session.getSelectionPreview('inorganic').atomCount).toBe(1);
    expect(session.getSelectionPreview('metals').atomCount).toBe(1);
    expect(session.getSelectionPreview('bymolecule resn LIG and name C1').atomCount).toBe(2);
  });

  it('executes remove, create, extract, get_area, and clashes commands', async () => {
    const session = new StudioSession();
    await session.openPdbText(MINI_COMPLEX_PDB, 'mini');

    const area = await session.executeCommand('get_area polymer');
    expect(area.status).toBe('ok');
    expect(area.message).toContain('Å²');

    const created = await session.executeCommand('create lig_only, organic');
    expect(created.status).toBe('ok');
    expect(session.getView().objects.map((o) => o.name)).toContain('lig_only');

    const removed = await session.executeCommand('remove mini and solvent');
    expect(removed.status).toBe('ok');
    expect(session.getSelectionPreview('mini and solvent').atomCount).toBe(0);

    const extracted = await session.executeCommand('extract metal_only, mini and metals');
    expect(extracted.status).toBe('ok');
    expect(session.getSelectionPreview('mini and metals').atomCount).toBe(0);
    expect(session.getSelectionPreview('metal_only').atomCount).toBe(1);

    const clashes = await session.executeCommand('clashes mini, 2.2');
    expect(clashes.status).toBe('ok');
  });

  it('preserves explicit aromatic/double bonds & CONECT in create/extract/save and remaps colliding chains across objects', async () => {
    const { serializeAtomsToPdb } = await import('@/commands/handlers/pymolOps');
    const session = new StudioSession();
    await session.openPdbText(MINI_COMPLEX_PDB, 'obj1');
    await session.openPdbText(MINI_COMPLEX_PDB, 'obj2');

    // Inject an explicit aromatic double bond on obj1's ligand to verify preservation.
    const domain = (session as any).domain;
    const obj1 = domain.objects.find((o: any) => o.name === 'obj1');
    obj1.bonds.push({ a: 'A:101:LIG:C1', b: 'A:101:LIG:O1', order: 2, aromatic: true });

    const pdbOut = serializeAtomsToPdb(obj1.atoms, obj1.bonds);
    expect(pdbOut).toContain('CONECT   14   15');

    const created = await session.executeCommand('create lig_copy, obj1 and organic');
    expect(created.status).toBe('ok');
    const ligCopy = (session as any).domain.objects.find((o: any) => o.name === 'lig_copy');
    const preserved = ligCopy.bonds.find(
      (b: any) =>
        (b.a === 'A:101:LIG:C1' && b.b === 'A:101:LIG:O1') ||
        (b.a === 'A:101:LIG:O1' && b.b === 'A:101:LIG:C1'),
    );
    expect(preserved?.order).toBe(2);
    expect(preserved?.aromatic).toBe(true);

    // Multi-object create with colliding Chain A auto-remaps second object's chain.
    const combined = await session.executeCommand('create both_ligs, (obj1 or obj2) and organic');
    expect(combined.status).toBe('ok');
    expect(combined.warnings?.some((w) => w.includes('Remapped chain'))).toBe(true);
    expect(session.getSelectionPreview('both_ligs').atomCount).toBe(4);
  });

  it('detects inter-object steric clashes between protein and overlapping ligand object', async () => {
    const session = new StudioSession();
    const protPdb = 'ATOM      1  CA  ALA A   1       0.000   0.000   0.000  1.00 20.00           C\nEND\n';
    const ligPdb = 'HETATM    1  C1  LIG B   1       1.000   0.000   0.000  1.00 20.00           C\nEND\n';
    await session.openPdbText(protPdb, 'prot');
    await session.openPdbText(ligPdb, 'lig');
    const res = await session.executeCommand('clashes all, 2.2');
    expect(res.status).toBe('ok');
    expect(res.message).toContain('1 clash found');
  });

  it('aligns multi-chain dimers across all homologous chains and rejects outlier residues iteratively', async () => {
    const makeDimerPdb = (shiftX: number, outlierShift: number) => {
      const residues = ['ALA', 'VAL', 'LEU', 'ILE', 'PHE', 'TYR', 'TRP', 'GLY'];
      const lines: string[] = [];
      let serial = 1;
      for (const [chainIdx, chain] of ['A', 'B'].entries()) {
        for (let i = 0; i < residues.length; i++) {
          const isOutlier = chain === 'A' && i === residues.length - 1;
          const x = i * 3.8 + shiftX + (isOutlier ? outlierShift : 0);
          const y = Math.sin(i) * 2.0 + chainIdx * 12.0;
          const z = Math.cos(i) * 1.5;
          const resn = residues[i]!;
          lines.push(
            `ATOM  ${String(serial++).padStart(5)}  CA  ${resn} ${chain}${String(i + 1).padStart(4)}    ` +
              `${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00           C`,
          );
        }
      }
      lines.push('END');
      return lines.join('\n');
    };
    const session = new StudioSession();
    await session.openPdbText(makeDimerPdb(0, 0), 'ref');
    await session.openPdbText(makeDimerPdb(20, 15), 'mob');
    const res = await session.executeCommand('align mob, ref, cycles=5, cutoff=2.0, fit=ca');
    expect(res.status).toBe('ok');
    // Both chains A->A and B->B matched, and the 15 Å outlier was rejected.
    expect(res.message).toContain('A→A');
    expect(res.message).toContain('B→B');
    expect(res.message).toContain('RMSD = 0.000 Å');
  });

  it('builds complete PyMOL A -> Find and A -> Modify cascade trees and dispatches commands', () => {
    const ran: string[] = [];
    const nodes = buildActionFindModifyNodes({
      expression: '1hsg',
      selectionTargetName: null,
      isObject: true,
      hasLigand: true,
      runCommand: (cmd) => ran.push(cmd),
      onAddHydrogens: vi.fn(),
      onRemoveHydrogens: vi.fn(),
    });
    expect(nodes.map((n) => n.type === 'submenu' && n.id)).toEqual(['action-find', 'action-modify']);
    const findNode = nodes[0]!;
    const modifyNode = nodes[1]!;
    if (findNode.type !== 'submenu' || modifyNode.type !== 'submenu') throw new Error('Expected submenus');

    // Trigger polar contacts -> to other atoms in object
    const polarSub = findNode.children[0]!;
    if (polarSub.type !== 'submenu') throw new Error('Expected polar contacts submenu');
    const polarAction = polarSub.children[0]!;
    if (polarAction.type === 'action') polarAction.run();
    expect(ran[0]).toBe('interactions (1hsg) and organic, 3.5');

    // Trigger modify -> around -> residues within 5 Å
    const aroundSub = modifyNode.children[0]!;
    if (aroundSub.type !== 'submenu') throw new Error('Expected around submenu');
    const around5 = aroundSub.children.find((c) => c.type === 'action' && c.id === 'modify-around-res-5');
    if (around5 && around5.type === 'action') around5.run();
    expect(ran[1]).toBe('select byres ((1hsg) around 5)');
  });
});
