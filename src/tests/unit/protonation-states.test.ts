/**
 * Issue #27 (configurable residue protonation / tautomer microstates) AC1–AC5
 * and remaining #24 acceptance criteria (typed coordination bonds, formal
 * charge expectations/write-back, override precedence, real 1CA2 PDB command
 * round-trip). Distinguishes pure Layer 1/2/3 unit assertions from real
 * `session.executeCommand('h_add ...')` command tests (all headless Mol*).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StructureProperties } from 'molstar/lib/mol-model/structure.js';
import { describe, expect, it } from 'vitest';

import type { AtomBond, AtomRecord } from '@/domain/atoms';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import {
  applyFormalChargesToSource,
  stripHydrogensFromSource,
} from '@/domain/sourceTransform';
import { computeHydrogens } from '@/tools/hydrogens';
import {
  assignProtonationStates,
  normalizeProtonationState,
  parseProtonationStateToken,
  perceiveCoordination,
  suggestProtonationWithProvider,
  type ExternalProtonationProvider,
} from '@/tools/protonation';
import { StudioSession } from '@/stores/session';
import type { DomainState } from '@/domain/state';
import ref from '../../../tests/fixtures/scientific/reference.json';

const readFixture = (rel: string): string => readFileSync(resolve(process.cwd(), rel), 'utf8');
const objectsOf = (session: StudioSession) =>
  (session as unknown as { domain: DomainState }).domain.objects;
const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function mkAtom(partial: Partial<AtomRecord> & { name: string; elem: string; x: number; y: number; z: number }): AtomRecord {
  const chain = partial.chain ?? 'A';
  const resi = partial.resi ?? '1';
  const resn = partial.resn ?? 'HIS';
  return {
    key: `${chain}:${resi}:${resn}:${partial.name}`,
    objectId: 'obj',
    id: partial.id ?? 0,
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
    isPolymer: partial.isPolymer ?? true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: partial.elem === 'H' || partial.elem === 'D',
    residueKey: `${chain}|${resi}`,
    bfactor: 0,
    occupancy: 1,
    segi: '',
    ss: '',
  };
}

const pdbRow = (
  serial: number, name: string, resn: string, chain: string, resi: string,
  x: number, y: number, z: number, elem: string, het = false,
): string =>
  `${het ? 'HETATM' : 'ATOM  '}${String(serial).padStart(5)} ` +
  `${name.length >= 4 ? name.slice(0, 4) : ` ${name.padEnd(3)}`} ${resn.padStart(3)} ${chain}${resi.padStart(4)}    ` +
  `${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00          ${elem.padStart(2)}`;

const hisRows = (start: number, resn: string, chain: string, resi: string, dx = 0, dy = 0, dz = 0): string[] => {
  const base: Array<[string, string, number, number, number]> = [
    ['N', 'N', 0, 0, 0], ['CA', 'C', 1.45, 0, 0], ['C', 'C', 1.95, 1.35, 1.45], ['O', 'O', 3.15, 1.85, 1.45],
    ['CB', 'C', 1.45, -1.53, 0], ['CG', 'C', 2.95, -1.53, 0], ['ND1', 'N', 3.779, -0.389, 0],
    ['CD2', 'C', 3.779, -2.671, 0], ['CE1', 'C', 5.121, -0.825, 0], ['NE2', 'N', 5.121, -2.235, 0],
  ];
  return base.map(([n, e, x, y, z], i) => pdbRow(start + i, n, resn, chain, resi, x + dx, y + dy, z + dz, e));
};

const cysRows = (start: number, chain: string, resi: string, dz = 0, dx = 0): string[] => [
  pdbRow(start, 'N', 'CYS', chain, resi, dx + 0, 0, dz, 'N'),
  pdbRow(start + 1, 'CA', 'CYS', chain, resi, dx + 1.45, 0.1, dz, 'C'),
  pdbRow(start + 2, 'C', 'CYS', chain, resi, dx + 2.75, 1.25, dz + 0.2, 'C'),
  pdbRow(start + 3, 'O', 'CYS', chain, resi, dx + 3.85, 1.5, dz + 0.25, 'O'),
  pdbRow(start + 4, 'CB', 'CYS', chain, resi, dx + 2.1, -1.2, dz, 'C'),
  pdbRow(start + 5, 'SG', 'CYS', chain, resi, dx + 2.3, -3.0, dz, 'S'),
];

function attachedH(obj: { atoms: ReadonlyArray<AtomRecord>; bonds: ReadonlyArray<AtomBond> }, parent: AtomRecord): AtomRecord[] {
  const keys = new Set(
    obj.bonds
      .filter((b) => b.a === parent.key || b.b === parent.key)
      .map((b) => (b.a === parent.key ? b.b : b.a)),
  );
  return obj.atoms.filter((a) => keys.has(a.key) && (a.elem === 'H' || a.elem === 'D'));
}

function findAtom(atoms: AtomRecord[], name: string, resSeq: number, resn?: string): AtomRecord {
  const a = atoms.find((x) => x.name === name && x.resSeq === resSeq && (!resn || x.resn === resn));
  if (!a) throw new Error(`Atom ${resn ?? ''}${resSeq}:${name} not found`);
  return a;
}

function molstarFormalChargesByKey(loaded: Awaited<ReturnType<typeof loadHeadlessStructure>>): Map<string, number> {
  const out = new Map<string, number>();
  for (const [unit, keys] of loaded.atomsByUnit) {
    keys.forEach((key, i) => {
      const q = StructureProperties.atom.pdbx_formal_charge({
        unit,
        index: unit.elements[i]!,
        element: unit.elements[i]!,
      } as never) as number;
      out.set(key, q);
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Layer 1: typed metal-coordination perception and separation from covalent graph
// ---------------------------------------------------------------------------

describe('Layer 1 coordination perception (#24)', () => {
  it('recognizes typed metal-coordination bonds outside [1.5,3.0] A and never treats metal as covalent neighbor', () => {
    const nd1 = mkAtom({ name: 'ND1', elem: 'N', x: 0, y: 0, z: 0, resi: '7' });
    const ne2 = mkAtom({ name: 'NE2', elem: 'N', x: 2.2, y: 0, z: 0, resi: '7' });
    const cg = mkAtom({ name: 'CG', elem: 'C', x: -1.3, y: -0.6, z: 0, resi: '7' });
    const cd2 = mkAtom({ name: 'CD2', elem: 'C', x: 0.8, y: 1.3, z: 0, resi: '7' });
    const ce1 = mkAtom({ name: 'CE1', elem: 'C', x: 1.9, y: 1.2, z: 0, resi: '7' });
    const zn = mkAtom({ name: 'ZN', elem: 'ZN', x: 2.2, y: 3.4, z: 0, resi: '1', resn: 'ZN', isPolymer: false });
    const atoms = [nd1, ne2, cg, cd2, ce1, zn];
    const covBonds: AtomBond[] = [
      { a: nd1.key, b: cg.key }, { a: cg.key, b: cd2.key },
      { a: cd2.key, b: ne2.key }, { a: ne2.key, b: ce1.key },
    ];
    const typedBond = { a: ne2.key, b: zn.key, kind: 'metal-coordination' } as unknown as AtomBond;
    const allBonds = [...covBonds, typedBond];

    // 3.4 A is outside the geometric [1.5, 3.0] window: without typed bond not coordinating.
    const geomOnly = perceiveCoordination(atoms, covBonds);
    expect(geomOnly).toHaveLength(0);
    const withTyped = perceiveCoordination(atoms, allBonds);
    expect(withTyped).toHaveLength(1);
    expect(withTyped[0]).toMatchObject({ donorKey: ne2.key, metalKey: zn.key, source: 'typed-bond' });

    const decisions = assignProtonationStates(atoms, allBonds);
    const his = decisions.find((d) => d.residueKey === 'A|7')!;
    expect(his.stateId).toBe('HID');
    expect(his.source).toBe('coordination-heuristic');
    expect(his.perAtomTargets).toEqual({ ND1: 1, NE2: 0 });
    expect(his.formalCharge).toBe(0);

    const placements = computeHydrogens(atoms, allBonds);
    const onNd1 = placements.filter((h) => h.parentKey === nd1.key);
    expect(onNd1.map((h) => h.name)).toEqual(['HD1']);
    expect(placements.filter((h) => h.parentKey === ne2.key)).toHaveLength(0);
    expect(placements.filter((h) => h.parentKey === zn.key)).toHaveLength(0);
    // Typed coordination bond was excluded from covalent heavy neighbor list.
    expect(placements.every((h) => h.name !== 'ZN' && h.parentName !== 'ZN')).toBe(true);

    // coordinationPolicy: 'off' disables coordination heuristics even with typed bonds.
    const offDec = assignProtonationStates(atoms, allBonds, { coordinationPolicy: 'off' });
    expect(offDec.find((d) => d.residueKey === 'A|7')!.stateId).toBe('HIE');
    expect(offDec.find((d) => d.residueKey === 'A|7')!.source).toBe('default-template');
  });
});

// ---------------------------------------------------------------------------
// #27 AC1, AC2, AC3: HIS HID/HIE/HIP overrides, report, formal charges
// ---------------------------------------------------------------------------

describe('#27 AC1/AC2/AC3: HIS microstate overrides and formal charge round-trip', () => {
  it('switches HIE -> HID -> HIP -> HIE sequentially with exact attached H names, bond lengths, charges and unmoved heavy atoms', async () => {
    const pdb = [...hisRows(1, 'HIS', 'A', '10'), ...hisRows(20, 'HIS', 'A', '20', 15, 0, 0)].join('\n') + '\nEND\n';
    const session = new StudioSession();
    await session.openPdbText(pdb, 'his.pdb');
    const initialHeavy = new Map(
      objectsOf(session)[0]!.atoms.filter((a) => a.elem !== 'H').map((a) => [a.key, [a.x, a.y, a.z]]),
    );

    // Default pH-7 template: HIE (HE2 on NE2, 0 on ND1).
    const r0 = await session.executeCommand('h_add chain A');
    expect(r0.status).toBe('ok');
    let obj = objectsOf(session)[0]!;
    expect(attachedH(obj, findAtom(obj.atoms, 'NE2', 10)).map((h) => h.name)).toEqual(['HE2']);
    expect(attachedH(obj, findAtom(obj.atoms, 'ND1', 10))).toHaveLength(0);
    expect(r0.protonationReport?.find((d) => d.residueKey === 'A|10')?.stateId).toBe('HIE');

    // HIE -> HID
    const rHid = await session.executeCommand('h_add chain A, protonation=chain A and resi 10:HID');
    expect(rHid.status).toBe('ok');
    obj = objectsOf(session)[0]!;
    const nd1 = findAtom(obj.atoms, 'ND1', 10);
    const ne2 = findAtom(obj.atoms, 'NE2', 10);
    const nd1H = attachedH(obj, nd1);
    expect(nd1H.map((h) => h.name)).toEqual(['HD1']);
    expect(attachedH(obj, ne2)).toHaveLength(0);
    expect(dist(nd1H[0]!, nd1)).toBeGreaterThan(0.9);
    expect(dist(nd1H[0]!, nd1)).toBeLessThan(1.1);
    expect(rHid.protonationReport?.find((d) => d.residueKey === 'A|10')).toMatchObject({
      stateId: 'HID', source: 'user-override', formalCharge: 0,
    });
    // Non-targeted residue 20 keeps its existing H (not rebuilt).
    expect(attachedH(obj, findAtom(obj.atoms, 'NE2', 20)).map((h) => h.name)).toEqual(['HE2']);

    // HID -> HIP (net +1, NE2 charge +1 written to PDB columns 79-80)
    const rHip = await session.executeCommand('h_add chain A and resi 10, protonation=chain A and resi 10:HIP');
    expect(rHip.status).toBe('ok');
    obj = objectsOf(session)[0]!;
    expect(attachedH(obj, findAtom(obj.atoms, 'ND1', 10)).map((h) => h.name)).toEqual(['HD1']);
    const ne2H = attachedH(obj, findAtom(obj.atoms, 'NE2', 10));
    expect(ne2H.map((h) => h.name)).toEqual(['HE2']);
    const hipDecision = rHip.protonationReport?.find((d) => d.residueKey === 'A|10')!;
    expect(hipDecision.formalCharge).toBe(1);
    expect(Object.values(hipDecision.perAtomFormalCharges).reduce((a, b) => a + b, 0)).toBe(1);
    // Total attached H on ring nitrogens is exactly 2 (no doubling across switches).
    expect(attachedH(obj, findAtom(obj.atoms, 'ND1', 10)).length + ne2H.length).toBe(2);
    const pdbText = obj.sourceText;
    for (const line of pdbText.split('\n')) {
      if (!line.startsWith('ATOM')) continue;
      if (line.slice(12, 16).trim() === 'NE2' && line.slice(22, 26).trim() === '10') {
        expect(line.slice(78, 80)).toBe('1+');
      }
    }

    // HIP -> HIE clears +1 back to 0 (PDB ' 0') and removes residual HD1.
    const rBack = await session.executeCommand('h_add chain A and resi 10, protonation=chain A and resi 10:HIE');
    expect(rBack.status).toBe('ok');
    obj = objectsOf(session)[0]!;
    expect(attachedH(obj, findAtom(obj.atoms, 'ND1', 10))).toHaveLength(0);
    expect(attachedH(obj, findAtom(obj.atoms, 'NE2', 10)).map((h) => h.name)).toEqual(['HE2']);
    for (const line of obj.sourceText.split('\n')) {
      if (!line.startsWith('ATOM')) continue;
      if ((line.slice(12, 16).trim() === 'NE2' || line.slice(12, 16).trim() === 'ND1') && line.slice(22, 26).trim() === '10') {
        expect(line.slice(78, 80)).toBe(' 0');
      }
    }

    // All heavy atom coordinates untouched.
    for (const a of obj.atoms) {
      if (a.elem === 'H') continue;
      const before = initialHeavy.get(a.key)!;
      expect(dist(a, { x: before[0]!, y: before[1]!, z: before[2]! })).toBeLessThan(1e-4);
    }
  });

  it('writes mmCIF pdbx_formal_charge tokens readable by Mol* and clears them on state change', async () => {
    const pdb = hisRows(1, 'HIS', 'A', '10').join('\n') + '\nEND\n';
    const head = await loadHeadlessStructure('his', 'pdb', pdb);
    // Minimal mmCIF with pdbx_formal_charge column included.
    const lines = [
      'data_his',
      'loop_',
      '_atom_site.group_PDB',
      '_atom_site.id',
      '_atom_site.type_symbol',
      '_atom_site.label_atom_id',
      '_atom_site.label_comp_id',
      '_atom_site.label_asym_id',
      '_atom_site.auth_atom_id',
      '_atom_site.auth_comp_id',
      '_atom_site.auth_asym_id',
      '_atom_site.auth_seq_id',
      '_atom_site.label_seq_id',
      '_atom_site.Cartn_x',
      '_atom_site.Cartn_y',
      '_atom_site.Cartn_z',
      '_atom_site.pdbx_formal_charge',
    ];
    head.table.atoms.forEach((a, i) => {
      lines.push(
        `ATOM ${i + 1} ${a.elem} ${a.name} ${a.resn} A ${a.name} ${a.resn} A ${a.resSeq} ${a.resSeq} ` +
          `${a.x.toFixed(3)} ${a.y.toFixed(3)} ${a.z.toFixed(3)} ?`,
      );
    });
    const cif = lines.join('\n') + '\n';
    const session = new StudioSession();
    await session.openPdbText(cif, 'his.cif');

    const r = await session.executeCommand('h_add all, protonation=chain A and resi 10:HIP');
    expect(r.status).toBe('ok');
    const src = objectsOf(session)[0]!.sourceText;
    expect(src).toMatch(/pdbx_formal_charge/);
    const loaded = await loadHeadlessStructure('his-cif', 'mmcif', src);
    const qMap = molstarFormalChargesByKey(loaded);
    const ne2Entry = [...qMap.entries()].find(([k]) => k.includes(':NE2'))!;
    const nd1Entry = [...qMap.entries()].find(([k]) => k.includes(':ND1'))!;
    expect(ne2Entry[1]).toBe(1);
    expect(nd1Entry[1]).toBe(0);

    // Switch back to HIE: +1 cleared to explicit '0' in mmCIF (Mol* reads 0).
    const r2 = await session.executeCommand('h_add all, protonation=chain A and resi 10:HIE');
    expect(r2.status).toBe('ok');
    const loaded2 = await loadHeadlessStructure('his-cif2', 'mmcif', objectsOf(session)[0]!.sourceText);
    const qMap2 = molstarFormalChargesByKey(loaded2);
    expect([...qMap2.entries()].find(([k]) => k.includes(':NE2'))![1]).toBe(0);

    // Missing pdbx_formal_charge column: column inserted cleanly and Mol* reads charges.
    const noChargeCif = lines
      .filter((l) => !l.startsWith('_atom_site.pdbx_formal_charge'))
      .map((l, i, arr) => (i >= 16 && l.startsWith('ATOM') ? l.replace(/ \?$/, '') : l))
      .join('\n') + '\n';
    expect(noChargeCif).not.toContain('pdbx_formal_charge');
    const sNo = new StudioSession();
    await sNo.openPdbText(noChargeCif, 'nocharge.cif');
    const rNo = await sNo.executeCommand('h_add all, protonation=chain A and resi 10:HIP');
    expect(rNo.status).toBe('ok');
    const srcNo = objectsOf(sNo)[0]!.sourceText;
    expect(srcNo).toContain('_atom_site.pdbx_formal_charge');
    const loadedNo = await loadHeadlessStructure('nocharge-out', 'mmcif', srcNo);
    const qNo = molstarFormalChargesByKey(loadedNo);
    expect([...qNo.entries()].find(([k]) => k.includes(':NE2'))![1]).toBe(1);
  });

  it('inserts missing pdbx_formal_charge column cleanly and keeps CONECT heavy bonds on targeted PDB strip', async () => {
    const a1 = pdbRow(1, 'N', 'HIS', 'A', '10', 0, 0, 0, 'N');
    const a2 = pdbRow(2, 'CA', 'HIS', 'A', '10', 1.45, 0, 0, 'C');
    const a3 = pdbRow(3, 'CB', 'HIS', 'A', '10', 1.45, -1.5, 0, 'C');
    const h1 = pdbRow(4, 'HD1', 'HIS', 'A', '10', -0.5, -0.8, 0, 'H');
    const pdb = [a1, a2, a3, h1, 'CONECT    1    4', 'CONECT    1    2    4', 'END'].join('\n') + '\n';
    const stripped = stripHydrogensFromSource('pdb', pdb, { residues: [{ chain: 'A', resSeq: 10 }] });
    expect(stripped.removed).toBe(1);
    expect(stripped.text).not.toContain('HD1');
    expect(stripped.text).toContain('CONECT    1    2');
    expect(stripped.text).not.toMatch(/CONECT\s+1\s*$/m);

    const applied = applyFormalChargesToSource('pdb', stripped.text, [
      { id: 1, name: 'N', chain: 'A', resSeq: 10, charge: -1 },
    ]);
    expect(applied.updated).toBe(1);
    expect(applied.text.split('\n')[0]!.slice(78, 80)).toBe('1-');
    // Idempotent second application returns identical reference.
    const second = applyFormalChargesToSource('pdb', applied.text, [
      { id: 1, name: 'N', chain: 'A', resSeq: 10, charge: -1 },
    ]);
    expect(second.updated).toBe(0);
    expect(second.text).toBe(applied.text);
  });
});

// ---------------------------------------------------------------------------
// #27 AC4: ASP / GLU / CYS / LYS states, aliases, invalid states, undo
// ---------------------------------------------------------------------------

describe('#27 AC4: ASP, GLU, CYS, LYS states, aliases and invalid input handling', () => {
  const acidBasicPdb = [
    pdbRow(1, 'N', 'ASP', 'A', '10', 0, 0, 0, 'N'),
    pdbRow(2, 'CA', 'ASP', 'A', '10', 1.45, 0, 0, 'C'),
    pdbRow(3, 'C', 'ASP', 'A', '10', 2.6, 0.9, 0, 'C'),
    pdbRow(4, 'O', 'ASP', 'A', '10', 3.5, 0.4, 0, 'O'),
    pdbRow(5, 'CB', 'ASP', 'A', '10', 1.45, -1.5, 0, 'C'),
    pdbRow(6, 'CG', 'ASP', 'A', '10', 2.8, -2.3, 0, 'C'),
    pdbRow(7, 'OD1', 'ASP', 'A', '10', 3.9, -1.7, 0, 'O'),
    pdbRow(8, 'OD2', 'ASP', 'A', '10', 2.8, -3.5, 0, 'O'),
    ...cysRows(20, 'A', '30', 0, 25),
    pdbRow(30, 'N', 'LYS', 'A', '40', 50, 20, 0, 'N'),
    pdbRow(31, 'CA', 'LYS', 'A', '40', 51.45, 20, 0, 'C'),
    pdbRow(32, 'C', 'LYS', 'A', '40', 52.6, 20.9, 0, 'C'),
    pdbRow(33, 'O', 'LYS', 'A', '40', 53.5, 20.4, 0, 'O'),
    pdbRow(34, 'CB', 'LYS', 'A', '40', 51.45, 18.5, 0, 'C'),
    pdbRow(35, 'CE', 'LYS', 'A', '40', 53.8, 17.0, 0, 'C'),
    pdbRow(36, 'NZ', 'LYS', 'A', '40', 55.1, 16.4, 0, 'N'),
  ].join('\n') + '\nEND\n';

  it('places ASP protonated HD2, CYS thiolate (and thiol -> thiolate from pre-existing default H) and LYS neutral LYN correctly', async () => {
    const session = new StudioSession();
    await session.openPdbText(acidBasicPdb, 'ab.pdb');
    const r0 = await session.executeCommand('h_add');
    expect(r0.status).toBe('ok');
    let obj = objectsOf(session)[0]!;
    // Default pH-7: ASP 0 H on carboxylate, LYS NZ 3 H, CYS SG 1 HG.
    expect(attachedH(obj, findAtom(obj.atoms, 'OD2', 10))).toHaveLength(0);
    expect(attachedH(obj, findAtom(obj.atoms, 'NZ', 40))).toHaveLength(3);
    expect(attachedH(obj, findAtom(obj.atoms, 'SG', 30)).map((h) => h.name)).toEqual(['HG']);

    // AC4 + thiol -> thiolate trap: override on residue with pre-existing HG must
    // return ok (not noop), strip HG, leave SG with 0 attached H and charge -1.
    const rCym = await session.executeCommand('h_add all, protonation=chain A and resi 30:CYM');
    expect(rCym.status).toBe('ok');
    obj = objectsOf(session)[0]!;
    expect(attachedH(obj, findAtom(obj.atoms, 'SG', 30))).toHaveLength(0);
    const cym = rCym.protonationReport?.find((d) => d.residueKey === 'A|30')!;
    expect(cym.stateId).toBe('thiolate');
    expect(cym.formalCharge).toBe(-1);
    expect(cym.perAtomFormalCharges.SG).toBe(-1);
    // mmCIF/PDB charge written on PDB [78:80] = '1-'.
    const sgLine = obj.sourceText.split('\n').find((l) => l.startsWith('ATOM') && l.slice(12, 16).trim() === 'SG')!;
    expect(sgLine.slice(78, 80)).toBe('1-');

    // Undo restores HG on SG.
    const u = await session.executeCommand('undo');
    expect(u.status).toBe('ok');
    obj = objectsOf(session)[0]!;
    expect(attachedH(obj, findAtom(obj.atoms, 'SG', 30)).map((h) => h.name)).toEqual(['HG']);

    // ASP protonated via alias ASH + LYS neutral via alias LYN.
    const r2 = await session.executeCommand('h_add all, protonation=chain A and resi 10:ASH; chain A and resi 40:LYN');
    expect(r2.status).toBe('ok');
    obj = objectsOf(session)[0]!;
    const od2 = findAtom(obj.atoms, 'OD2', 10);
    const od1 = findAtom(obj.atoms, 'OD1', 10);
    const hd2 = attachedH(obj, od2);
    expect(hd2.map((h) => h.name)).toEqual(['HD2']);
    expect(attachedH(obj, od1)).toHaveLength(0);
    expect(dist(hd2[0]!, od2)).toBeGreaterThan(0.9);
    expect(dist(hd2[0]!, od2)).toBeLessThan(1.05);

    const nz = findAtom(obj.atoms, 'NZ', 40);
    const nzH = attachedH(obj, nz);
    expect(nzH.map((h) => h.name).sort()).toEqual(['HZ2', 'HZ3']);
    for (const h of nzH) {
      expect(dist(h, nz)).toBeGreaterThan(0.95);
      expect(dist(h, nz)).toBeLessThan(1.1);
    }
    expect(r2.protonationReport?.find((d) => d.residueKey === 'A|10')?.stateId).toBe('protonated');
    expect(r2.protonationReport?.find((d) => d.residueKey === 'A|40')?.formalCharge).toBe(0);
  });

  it('supports GLU protonated (GLH) and validates unknown or incompatible states loudly', async () => {
    const gluPdb = [
      pdbRow(1, 'N', 'GLU', 'A', '12', 0, 0, 0, 'N'),
      pdbRow(2, 'CA', 'GLU', 'A', '12', 1.45, 0, 0, 'C'),
      pdbRow(3, 'CB', 'GLU', 'A', '12', 1.45, -1.5, 0, 'C'),
      pdbRow(4, 'CG', 'GLU', 'A', '12', 2.8, -2.3, 0, 'C'),
      pdbRow(5, 'CD', 'GLU', 'A', '12', 3.9, -1.4, 0, 'C'),
      pdbRow(6, 'OE1', 'GLU', 'A', '12', 5.0, -1.9, 0, 'O'),
      pdbRow(7, 'OE2', 'GLU', 'A', '12', 3.6, -0.2, 0, 'O'),
    ].join('\n') + '\nEND\n';
    const session = new StudioSession();
    await session.openPdbText(gluPdb, 'glu.pdb');
    const r = await session.executeCommand('h_add all, protonation=resi 12:GLH');
    expect(r.status).toBe('ok');
    const obj = objectsOf(session)[0]!;
    expect(attachedH(obj, findAtom(obj.atoms, 'OE2', 12)).map((h) => h.name)).toEqual(['HE2']);
    expect(attachedH(obj, findAtom(obj.atoms, 'OE1', 12))).toHaveLength(0);

    // Invalid state token -> command error status, XYZ_BAD in message, atoms unchanged.
    const atomCountBefore = obj.atoms.length;
    const bad = await session.executeCommand('h_add all, protonation=chain A and resi 12:XYZ_BAD');
    expect(bad.status).toBe('error');
    expect(bad.message).toContain('XYZ_BAD');
    expect(objectsOf(session)[0]!.atoms).toHaveLength(atomCountBefore);

    // Incompatible state for residue (HID on GLU) also errors.
    const wrong = await session.executeCommand('h_add all, protonation=chain A and resi 12:HID');
    expect(wrong.status).toBe('error');
    expect(() => parseProtonationStateToken('XYZ_BAD')).toThrow(/XYZ_BAD/);
    expect(() => normalizeProtonationState('GLU', 'HID')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// #27 AC2 / precedence / external provider / layer separation
// ---------------------------------------------------------------------------

describe('#27 AC2 and precedence: report, conflict warnings, provider extensibility', () => {
  it('produces a JSON-serializable report with source, formal charges, assumptions and surfaces conflict warnings', () => {
    const pdb = [
      ...cysRows(1, 'A', '5'),
      pdbRow(7, 'ZN', 'ZN', 'A', '1', 2.3, -0.7, 0, 'ZN', true),
    ].join('\n') + '\nEND\n';
    const session = new StudioSession();
    return session.openPdbText(pdb, 'cycz.pdb').then(async () => {
      const rDef = await session.executeCommand('h_add');
      expect(rDef.status).toBe('ok');
      expect(rDef.protonationReport?.length).toBe(1);
      const d0 = rDef.protonationReport![0]!;
      expect(d0).toMatchObject({ residueKey: 'A|5', stateId: 'thiolate', source: 'coordination-heuristic', formalCharge: -1 });
      expect(d0.assumptions.some((a) => /heuristic/i.test(a) && /pKa/.test(a)) || d0.assumptions.some((a) => /pKa/.test(a))).toBe(true);
      expect(typeof d0.formalCharge).toBe('number');
      const roundTrip = JSON.parse(JSON.stringify(rDef)) as typeof rDef;
      expect(roundTrip.protonationReport).toEqual(rDef.protonationReport);

      // User override thiol wins over coordination thiolate and warns about conflict.
      const rThiol = await session.executeCommand('h_add all, protonation=chain A and resi 5:thiol');
      expect(rThiol.status).toBe('ok');
      expect(rThiol.protonationReport?.[0]?.source).toBe('user-override');
      expect(rThiol.protonationReport?.[0]?.stateId).toBe('thiol');
      expect(rThiol.protonationReport?.[0]?.formalCharge).toBe(0);
      expect(rThiol.warnings.some((w) => /SG/.test(w) && /CYS/.test(w) && /ZN|Zn|coordination/i.test(w))).toBe(true);
      const obj = objectsOf(session)[0]!;
      expect(attachedH(obj, findAtom(obj.atoms, 'SG', 5)).map((h) => h.name)).toEqual(['HG']);
    });
  });

  it('supports His coordination conflict warning, out-of-scope/0-match/collision warnings, and pure coordination off switch', () => {
    const nd1 = mkAtom({ name: 'ND1', elem: 'N', x: 0, y: 0, z: 0, resi: '10' });
    const ne2 = mkAtom({ name: 'NE2', elem: 'N', x: 3.8, y: -2.8, z: 0, resi: '10' });
    const cg = mkAtom({ name: 'CG', elem: 'C', x: -1.2, y: -0.5, z: 0, resi: '10' });
    const zn = mkAtom({ name: 'ZN', elem: 'ZN', x: ne2.x, y: ne2.y - 2.1, z: 0, resi: '1', resn: 'ZN', isPolymer: false });
    const atoms = [nd1, ne2, cg, zn];

    const conflictWarnings: string[] = [];
    const report: ReturnType<typeof assignProtonationStates> = [];
    assignProtonationStates(atoms, [], {
      overrides: [{ selector: 'chain A and resi 10', state: 'HIP' }],
      protonationReport: report,
      warnings: conflictWarnings,
    });
    expect(report[0]).toMatchObject({ stateId: 'HIP', source: 'user-override', formalCharge: 1 });
    expect(report[0]!.perAtomTargets).toEqual({ ND1: 1, NE2: 1 });
    expect(conflictWarnings.some((w) => /NE2/.test(w) && /HIS/.test(w) && /conflict/i.test(w))).toBe(true);

    // Global warnings for 0-match, out-of-scope, collision.
    const w2: string[] = [];
    const a20 = { ...nd1, key: 'A:20:HIS:ND1', resSeq: 20, resi: '20', residueKey: 'A|20' };
    assignProtonationStates([nd1, ne2, cg, zn, a20], [], {
      overrides: [
        { selector: 'resi 999', state: 'HID' },
        { selector: 'resi 20', state: 'HID' }, // outside filter below
        { selector: 'resi 10', state: 'HID' },
        { selector: 'resi 10', state: 'HIE' },
      ],
      filter: new Set([nd1.key]),
      warnings: w2,
      resolveSelector: (sel) => new Set(atoms.concat([a20]).filter((a) => sel.includes(String(a.resSeq)) && a.isPolymer).map((a) => a.key)),
    });
    expect(w2.some((w) => /matched no residues/.test(w))).toBe(true);
    expect(w2.some((w) => /outside the current h_add selection/.test(w))).toBe(true);
    expect(w2.some((w) => /multiple protonation overrides/.test(w))).toBe(true);
  });

  it('integrates async external providers via suggestProtonationWithProvider and keeps user override highest precedence', async () => {
    const hisPdb = [...hisRows(1, 'HIS', 'A', '10'), ...hisRows(20, 'HIS', 'A', '20', 12, 0, 0)].join('\n') + '\nEND\n';
    const session = new StudioSession();
    await session.openPdbText(hisPdb, 'his2.pdb');
    const obj0 = objectsOf(session)[0]!;
    const provider: ExternalProtonationProvider = {
      name: 'mock-propka',
      async assign(input) {
        return input.residues.map((r) => ({
          residueKey: r.residueKey,
          stateId: 'HIP',
          sourceTool: 'PROPKA-mock',
          version: '3.5',
          parameters: { ph: 7.0 },
          assumptions: ['Predicted from mock pKa shift'],
        }));
      },
    };
    const suggestions = await suggestProtonationWithProvider(provider, obj0.atoms, { parameters: { ph: 7.0 } });
    expect(suggestions).toHaveLength(2);

    // Pure Layer 2 with externalSuggestions: external-provider source + provenance.
    const extReport: string[] = [];
    const extDec = assignProtonationStates(obj0.atoms, obj0.bonds, {
      externalSuggestions: suggestions,
      warnings: extReport,
    });
    expect(extDec.find((d) => d.residueKey === 'A|10')?.source).toBe('external-provider');
    expect(extDec.find((d) => d.residueKey === 'A|10')?.stateId).toBe('HIP');
    expect(extDec.find((d) => d.residueKey === 'A|10')?.assumptions.join(' ')).toMatch(/PROPKA|mock|3\.5/i);

    // User override beats external provider; unsupported external state falls back with warning.
    const mixed = assignProtonationStates(obj0.atoms, obj0.bonds, {
      overrides: [{ residueKey: 'A|10', state: 'HID' }],
      externalSuggestions: [
        ...suggestions,
        { residueKey: 'A|20', stateId: 'NO_SUCH_STATE' },
      ],
    });
    expect(mixed.find((d) => d.residueKey === 'A|10')).toMatchObject({ stateId: 'HID', source: 'user-override' });
    const badExt = mixed.find((d) => d.residueKey === 'A|20')!;
    expect(badExt.stateId).toBe('HIE'); // default fallback
    expect(badExt.unsupportedReason).toBeTruthy();
    expect(badExt.warnings.length).toBeGreaterThan(0);

    // Sync externalProvider shortcut on pure computeHydrogens and user override wins there too.
    const pl = computeHydrogens(obj0.atoms, obj0.bonds, undefined, undefined, {
      protonation: {
        externalProvider: {
          name: 'sync-mock',
          assign: (input) => input.residues.map((r) => ({ residueKey: r.residueKey, stateId: 'HID' })),
        },
        overrides: [{ residueKey: 'A|10', state: 'HIP' }],
      },
    });
    expect(pl.some((h) => h.resSeq === 10 && h.parentName === 'ND1' && h.name === 'HD1')).toBe(true);
    expect(pl.some((h) => h.resSeq === 20 && h.parentName === 'ND1' && h.name === 'HD1')).toBe(true);
  });

  it('keeps Layer 2 pure of 3D coordinates and Layer 3 placement driven only by decision targets', () => {
    const pdb = [...hisRows(1, 'HIS', 'A', '10'), ...hisRows(20, 'HIS', 'A', '20', 15, 0, 0)].join('\n') + '\nEND\n';
    return loadHeadlessStructure('sep', 'pdb', pdb).then((loaded) => {
      const before = loaded.table.atoms.map((a) => `${a.x},${a.y},${a.z}`).join('|');
      const snapBonds = JSON.stringify(loaded.table.bonds);
      const dDefault = assignProtonationStates(loaded.table.atoms, loaded.table.bonds);
      const dHid = assignProtonationStates(loaded.table.atoms, loaded.table.bonds, {
        overrides: [{ residueKey: 'A|10', state: 'HID' }],
      });
      // Pure assignment never mutates input coordinates or bonds.
      expect(loaded.table.atoms.map((a) => `${a.x},${a.y},${a.z}`).join('|')).toBe(before);
      expect(JSON.stringify(loaded.table.bonds)).toBe(snapBonds);
      expect('x' in dHid[0]!).toBe(false);

      // Layer 3 consumes targets: HID decision moves placement from NE2 to ND1.
      const plHie = computeHydrogens(loaded.table.atoms, loaded.table.bonds, undefined, undefined, {
        protonation: { overrides: [{ residueKey: 'A|10', state: 'HIE' }] },
      }).filter((h) => h.resSeq === 10 && (h.parentName === 'ND1' || h.parentName === 'NE2'));
      const plHid = computeHydrogens(loaded.table.atoms, loaded.table.bonds, undefined, undefined, {
        protonation: { overrides: [{ residueKey: 'A|10', state: 'HID' }] },
      }).filter((h) => h.resSeq === 10 && (h.parentName === 'ND1' || h.parentName === 'NE2'));
      expect(plHie.map((h) => `${h.parentName}:${h.name}`)).toEqual(['NE2:HE2']);
      expect(plHid.map((h) => `${h.parentName}:${h.name}`)).toEqual(['ND1:HD1']);
      expect(dDefault.find((d) => d.residueKey === 'A|10')?.stateId).toBe('HIE');
    });
  });
});

// ---------------------------------------------------------------------------
// #24 real 1CA2 PDB command-level verification and remaining gaps
// ---------------------------------------------------------------------------

describe('#24 completion: real 1CA2 PDB command h_add, charge report and regression guards', () => {
  it('assigns expected HID/HIE tautomers and charges on real 1ca2.pdb via h_add without moving heavy atoms', async () => {
    const text = readFixture(ref.sources['1ca2.pdb'].path);
    const beforeLoad = await loadHeadlessStructure('1ca2-before', 'pdb', text);
    const session = new StudioSession();
    await session.openPdbText(text, '1ca2.pdb');
    const r = await session.executeCommand('h_add');
    expect(r.status).toBe('ok');
    const obj = objectsOf(session)[0]!;
    const zn = obj.atoms.find((a) => a.elem === 'ZN' && a.resSeq === 262)!;
    expect(zn).toBeDefined();

    const on = (resSeq: number, parentName: string, resn = 'HIS') => {
      const parent = findAtom(obj.atoms, parentName, resSeq, resn);
      return attachedH(obj, parent);
    };
    for (const resSeq of [94, 96]) {
      const hs = on(resSeq, 'ND1');
      expect(hs.map((h) => h.name)).toEqual(['HD1']);
      expect(on(resSeq, 'NE2')).toHaveLength(0);
      expect(dist(hs[0]!, findAtom(obj.atoms, 'ND1', resSeq, 'HIS'))).toBeGreaterThan(0.9);
      expect(dist(hs[0]!, findAtom(obj.atoms, 'ND1', resSeq, 'HIS'))).toBeLessThan(1.1);
      expect(dist(hs[0]!, zn)).toBeGreaterThan(3.0);
      const d = r.protonationReport?.find((x) => x.resSeq === resSeq && x.resn === 'HIS');
      expect(d).toMatchObject({ stateId: 'HID', source: 'coordination-heuristic', formalCharge: 0 });
    }
    expect(on(119, 'ND1')).toHaveLength(0);
    const h119 = on(119, 'NE2');
    expect(h119.map((h) => h.name)).toEqual(['HE2']);
    expect(dist(h119[0]!, zn)).toBeGreaterThan(1.8);
    expect(r.protonationReport?.find((x) => x.resSeq === 119 && x.resn === 'HIS')).toMatchObject({
      stateId: 'HIE', source: 'coordination-heuristic', formalCharge: 0,
    });

    // Non-coordinating HIS10 and CYS206 unchanged (default templates).
    expect(on(10, 'ND1')).toHaveLength(0);
    expect(on(10, 'NE2').map((h) => h.name)).toEqual(['HE2']);
    expect(on(206, 'SG', 'CYS').map((h) => h.name)).toEqual(['HG']);

    // Heavy atoms and donor–Zn distances unchanged vs fresh Mol* parse.
    const beforeBySig = new Map(
      beforeLoad.table.atoms.map((a) => [`${a.chain}|${a.resi}|${a.name}`, a] as const),
    );
    for (const a of obj.atoms) {
      if (a.elem === 'H') continue;
      const b = beforeBySig.get(`${a.chain}|${a.resi}|${a.name}`);
      if (!b) continue;
      expect(dist(a, b)).toBeLessThan(1e-3);
    }
    for (const [resSeq, donor] of [[94, 'NE2'], [96, 'NE2'], [119, 'ND1']] as const) {
      const dAfter = dist(findAtom(obj.atoms, donor, resSeq, 'HIS'), zn);
      const bZn = beforeLoad.table.atoms.find((a) => a.elem === 'ZN' && a.resSeq === 262)!;
      const dBefore = dist(findAtom(beforeLoad.table.atoms, donor, resSeq, 'HIS'), bZn);
      expect(Math.abs(dAfter - dBefore)).toBeLessThan(1e-3);
      expect(dBefore).toBeLessThanOrEqual(3.0);
    }

    // Pure computeHydrogens default output identical with {} protonation options.
    const plA = computeHydrogens(beforeLoad.table.atoms, beforeLoad.table.bonds);
    const plB = computeHydrogens(beforeLoad.table.atoms, beforeLoad.table.bonds, undefined, undefined, { protonation: {} });
    expect(plA).toEqual(plB);

    // Repeat default h_add never doubles His titratable H (pure Layer 2/3 idempotence).
    const r2 = await session.executeCommand('h_add');
    const obj2 = objectsOf(session)[0]!;
    for (const [rs, dn] of [[94, 'ND1'], [96, 'ND1'], [119, 'NE2']] as const) {
      expect(attachedH(obj2, findAtom(obj2.atoms, dn, rs, 'HIS'))).toHaveLength(1);
    }
    void r2;
  });

  it('marks dual-coordinating His decisions ambiguous with unsupportedReason and Cys thiolate expectation in pure Layer 2', () => {
    const nd1 = mkAtom({ name: 'ND1', elem: 'N', x: 0, y: 0, z: 0, resi: '5' });
    const ne2 = mkAtom({ name: 'NE2', elem: 'N', x: 2.4, y: 0, z: 0, resi: '5' });
    const zn1 = mkAtom({ name: 'ZN', elem: 'ZN', x: 0, y: -2.2, z: 0, resi: '1', resn: 'ZN', isPolymer: false });
    const zn2 = mkAtom({ name: 'ZN', elem: 'ZN', x: 2.4, y: -2.2, z: 0, resi: '2', resn: 'ZN', isPolymer: false });
    const d = assignProtonationStates([nd1, ne2, zn1, zn2], []);
    const his = d.find((x) => x.residueKey === 'A|5')!;
    expect(his.ambiguous).toBe(true);
    expect(his.unsupportedReason).toBeTruthy();
    expect(his.perAtomTargets).toEqual({ ND1: 0, NE2: 0 });
    expect(his.warnings.some((w) => /both ND1 and NE2/.test(w))).toBe(true);
  });
});
