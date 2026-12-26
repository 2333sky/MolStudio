import { describe, expect, it, vi } from 'vitest';
import { applyThemeColors } from '@/tools/colorThemes';
import { computeHydrogens } from '@/tools/hydrogens';
import { safeCsvCell } from '@/tools/csv';
import { inferCovalentBondPairs } from '@/domain/bonds';
import { mergePdbAnnotations, parsePdbText } from '@/domain/pdb';
import { addHydrogensToSource } from '@/domain/sourceTransform';
import { describeInteractionThresholds } from '@/engine/molstarCore';
import { buildActionFindModifyNodes } from '@/components/object-panel/actionMenuTree';
import { finalizeAtoms, type AtomBond, type AtomRecord } from '@/domain/atoms';
import { emptyDomain } from '@/domain/state';
import { StudioSession } from '@/stores/session';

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
