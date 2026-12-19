import { describe, expect, it } from 'vitest';
import { computeHydrogens } from '@/tools/hydrogens';
import { addHydrogensToSource } from '@/domain/sourceTransform';
import type { AtomBond, AtomRecord } from '@/domain/atoms';
import { StudioSession } from '@/stores/session';

// ---------------------------------------------------------------------------
// Engine fixtures
// ---------------------------------------------------------------------------

function mkAtom(partial: Partial<AtomRecord> & { name: string; elem: string; x: number; y: number; z: number }): AtomRecord {
  const chain = partial.chain ?? 'A';
  const resi = partial.resi ?? '1';
  const resn = partial.resn ?? 'ALA';
  const base: AtomRecord = {
    key: `${chain}:${resi}:${resn}:${partial.name}`,
    objectId: 'obj',
    id: 0,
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
    bfactor: 0,
    occupancy: 1,
    segi: '',
    ss: '',
  };
  return { ...base, ...partial };
}

function bond(a: AtomRecord, b: AtomRecord): AtomBond {
  return { a: a.key, b: b.key };
}

/** ALA with realistic geometry; N is the free (charged) N-terminus. */
function alaFixture() {
  const n = mkAtom({ name: 'N', elem: 'N', x: 0, y: 0, z: 0 });
  const ca = mkAtom({ name: 'CA', elem: 'C', x: 1.45, y: 0, z: 0 });
  const c = mkAtom({ name: 'C', elem: 'C', x: 2.0, y: 1.35, z: 0 });
  const o = mkAtom({ name: 'O', elem: 'O', x: 1.2, y: 2.28, z: 0 });
  const cb = mkAtom({ name: 'CB', elem: 'C', x: 2.1, y: -0.85, z: 1.15 });
  const atoms = [n, ca, c, o, cb];
  const bonds = [bond(n, ca), bond(ca, c), bond(c, o), bond(ca, cb)];
  return { atoms, bonds, n, ca, c, o, cb };
}

function distance(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

describe('computeHydrogens', () => {
  it('protonates a free alanine at pH 7 (N-terminus 3H, CA 1H, CB 3H; carbonyl untouched)', () => {
    const { atoms, bonds, n, ca, cb } = alaFixture();
    const out = computeHydrogens(atoms, bonds);
    expect(out).toHaveLength(7);
    const byParent = new Map<string, typeof out>();
    for (const h of out) {
      if (!byParent.has(h.parentKey)) byParent.set(h.parentKey, []);
      byParent.get(h.parentKey)!.push(h);
    }
    expect(byParent.get(n.key)!.map((h) => h.name)).toEqual(['H1', 'H2', 'H3']);
    expect(byParent.get(ca.key)!.map((h) => h.name)).toEqual(['HA']);
    expect(byParent.get(cb.key)!.map((h) => h.name)).toEqual(['HB1', 'HB2', 'HB3']);
    for (const h of byParent.get(n.key)!) expect(distance(h, n)).toBeCloseTo(1.01, 2);
    for (const h of byParent.get(cb.key)!) expect(distance(h, cb)).toBeCloseTo(1.09, 2);
    // Tetrahedral H–N–H angles on the charged terminus.
    const hs = byParent.get(n.key)!;
    const v = hs.map((h) => [h.x - n.x, h.y - n.y, h.z - n.z]);
    const dot01 = v[0][0] * v[1][0] + v[0][1] * v[1][1] + v[0][2] * v[1][2];
    expect(dot01 / (1.01 * 1.01)).toBeCloseTo(-1 / 3, 1);
  });

  it('subtracts hydrogens that already exist', () => {
    const { atoms, bonds, n } = alaFixture();
    const existing = mkAtom({ name: 'H', elem: 'H', x: -0.5, y: 0.8, z: 0 });
    const out = computeHydrogens([...atoms, existing], [...bonds, bond(n, existing)]);
    const terminal = out.filter((h) => h.parentKey === n.key);
    expect(terminal).toHaveLength(2);
  });

  it('gives water two hydrogens at 104.5° and 0.97 Å', () => {
    const o = mkAtom({ name: 'O', elem: 'O', x: 5, y: 5, z: 5, resn: 'HOH', isPolymer: false, isSolvent: true });
    const out = computeHydrogens([o], []);
    expect(out.map((h) => h.name)).toEqual(['H1', 'H2']);
    expect(distance(out[0], o)).toBeCloseTo(0.97, 2);
    expect(distance(out[1], o)).toBeCloseTo(0.97, 2);
    const angle =
      (Math.acos(
        ((out[0].x - 5) * (out[1].x - 5) + (out[0].y - 5) * (out[1].y - 5) + (out[0].z - 5) * (out[1].z - 5)) /
          (0.97 * 0.97),
      ) *
        180) /
      Math.PI;
    expect(angle).toBeCloseTo(104.5, 0);
  });

  it('protonates an aromatic ring once per carbon, pointing outward', () => {
    const atoms: AtomRecord[] = [];
    const bonds: AtomBond[] = [];
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3;
      atoms.push(
        mkAtom({
          name: `C${i + 1}`,
          elem: 'C',
          x: 1.39 * Math.cos(a),
          y: 1.39 * Math.sin(a),
          z: 0,
          resn: 'BEN',
          isPolymer: false,
          isOrganic: true,
        }),
      );
    }
    for (let i = 0; i < 6; i++) bonds.push(bond(atoms[i], atoms[(i + 1) % 6]));
    const out = computeHydrogens(atoms, bonds);
    expect(out).toHaveLength(6);
    for (const h of out) {
      expect(Math.hypot(h.x, h.y)).toBeCloseTo(1.39 + 1.09, 1);
      expect(h.z).toBeCloseTo(0, 5);
    }
  });

  it('skips disulfide SG, protonates LYS NZ three times, and ignores metals', () => {
    const sg1 = mkAtom({ name: 'SG', elem: 'S', x: 0, y: 0, z: 0, resn: 'CYS', resi: '1' });
    const cb1 = mkAtom({ name: 'CB', elem: 'C', x: 1.5, y: 0, z: 0, resn: 'CYS', resi: '1' });
    const sg2 = mkAtom({ name: 'SG', elem: 'S', x: 0, y: 2.05, z: 0, resn: 'CYS', resi: '2' });
    const cb2 = mkAtom({ name: 'CB', elem: 'C', x: 1.5, y: 2.05, z: 0, resn: 'CYS', resi: '2' });
    const ce = mkAtom({ name: 'CE', elem: 'C', x: 5, y: 0, z: 0, resn: 'LYS', resi: '3' });
    const nz = mkAtom({ name: 'NZ', elem: 'N', x: 6.47, y: 0, z: 0, resn: 'LYS', resi: '3' });
    const zn = mkAtom({ name: 'ZN', elem: 'ZN', x: 9, y: 9, z: 9, resn: 'ZN', isPolymer: false });
    const out = computeHydrogens(
      [sg1, cb1, sg2, cb2, ce, nz, zn],
      [bond(sg1, cb1), bond(sg2, cb2), bond(sg1, sg2), bond(ce, nz)],
    );
    expect(out.some((h) => h.parentKey === sg1.key || h.parentKey === sg2.key)).toBe(false);
    expect(out.some((h) => h.parentKey === zn.key)).toBe(false);
    expect(out.filter((h) => h.parentKey === nz.key).map((h) => h.name)).toEqual(['HZ1', 'HZ2', 'HZ3']);
  });

  it('honors the selection filter', () => {
    const { atoms, bonds, cb } = alaFixture();
    const out = computeHydrogens(atoms, bonds, new Set([cb.key]));
    expect(out).toHaveLength(3);
    expect(out.every((h) => h.parentKey === cb.key)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Source rewrite
// ---------------------------------------------------------------------------

describe('addHydrogensToSource', () => {
  const placement = {
    parentId: 2,
    parentName: 'CA',
    chain: 'A',
    resSeq: 1,
    insCode: '',
    resn: 'ALA',
    name: 'HA',
    x: 1.9,
    y: -0.4,
    z: 0.9,
    polymer: true,
    solvent: false,
  };

  it('appends a well-formed PDB hydrogen row before END', () => {
    const pdb = [
      'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
      'ATOM      2  CA  ALA A   1       1.450   0.000   0.000  1.00 20.00           C',
      'END',
    ].join('\n');
    const { text, added } = addHydrogensToSource('pdb', pdb, [placement]);
    expect(added).toBe(1);
    const lines = text.split('\n');
    expect(lines).toHaveLength(4);
    const row = lines[2];
    expect(row.slice(0, 6)).toBe('ATOM  ');
    expect(row.slice(6, 11).trim()).toBe('3');
    expect(row.slice(12, 16).trim()).toBe('HA');
    expect(row.slice(17, 20).trim()).toBe('ALA');
    expect(row.slice(21, 22)).toBe('A');
    expect(row.slice(22, 26).trim()).toBe('1');
    expect(Number(row.slice(30, 38))).toBeCloseTo(1.9, 3);
    expect(Number(row.slice(38, 46))).toBeCloseTo(-0.4, 3);
    expect(Number(row.slice(46, 54))).toBeCloseTo(0.9, 3);
    expect(row.slice(76, 78).trim()).toBe('H');
    expect(lines[3]).toBe('END');
  });

  it('appends a cloned mmCIF atom_site row with H type and fresh id', () => {
    const cif = [
      'data_test',
      'loop_',
      '_atom_site.group_PDB',
      '_atom_site.id',
      '_atom_site.type_symbol',
      '_atom_site.label_atom_id',
      '_atom_site.label_alt_id',
      '_atom_site.label_comp_id',
      '_atom_site.label_asym_id',
      '_atom_site.auth_asym_id',
      '_atom_site.label_seq_id',
      '_atom_site.auth_seq_id',
      '_atom_site.Cartn_x',
      '_atom_site.Cartn_y',
      '_atom_site.Cartn_z',
      '_atom_site.occupancy',
      '_atom_site.B_iso_or_equiv',
      'ATOM 1 N N . ALA A A 1 1 0.000 0.000 0.000 1.00 20.00',
      'ATOM 2 C CA . ALA A A 1 1 1.450 0.000 0.000 1.00 20.00',
      '#',
    ].join('\n');
    const { text, added } = addHydrogensToSource('mmcif', cif, [placement]);
    expect(added).toBe(1);
    const row = text.split('\n').find((line) => line.startsWith('ATOM 3 '));
    expect(row).toBeTruthy();
    const fields = row!.split(/\s+/);
    expect(fields[2]).toBe('H');
    expect(fields[3]).toBe('HA');
    expect(fields[5]).toBe('ALA');
    expect(fields[10]).toBe('1.900');
    expect(fields[11]).toBe('-0.400');
    expect(fields[12]).toBe('0.900');
    // The original rows and the trailing comment survive untouched.
    expect(text).toContain('ATOM 2 C CA . ALA A A 1 1 1.450 0.000 0.000 1.00 20.00');
    expect(text.trimEnd().endsWith('#')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// h_add command end to end (headless PDB path)
// ---------------------------------------------------------------------------

function atomLine(serial: number, name: string, resn: string, chain: string, resi: number, x: number, y: number, z: number, elem: string): string {
  const line = Array.from({ length: 80 }, () => ' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, 'ATOM  ');
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(resi).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

const H_ADD_PDB =
  [
    atomLine(1, 'N', 'ALA', 'A', 1, 0, 0, 0, 'N'),
    atomLine(2, 'CA', 'ALA', 'A', 1, 1.45, 0, 0, 'C'),
    atomLine(3, 'C', 'ALA', 'A', 1, 2.0, 1.35, 0, 'C'),
    atomLine(4, 'O', 'ALA', 'A', 1, 1.2, 2.28, 0, 'O'),
    atomLine(5, 'CB', 'ALA', 'A', 1, 2.1, -0.85, 1.15, 'C'),
    atomLine(6, 'O', 'HOH', 'A', 101, 5, 5, 5, 'O'),
    'END',
  ].join('\n') + '\n';

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('h_add command', () => {
  it('adds template hydrogens, is undoable, and is a noop when already protonated', async () => {
    const session = new StudioSession();
    await session.openPdbText(H_ADD_PDB, 'ala');
    await settle();
    const objectId = session.getView().objects[0].id;
    expect(session.getView().objects[0].atomCount).toBe(6);

    const outcome = await session.executeCommand('h_add');
    expect(outcome.status).toBe('ok');
    const view = session.getView();
    expect(view.objects[0].atomCount).toBe(15); // 7 on ALA + 2 on water
    expect(view.consoleLog.some((entry) => /Added 9 hydrogen atoms/.test(entry.text))).toBe(true);

    // Representations and the stored source stay consistent: a second run is a noop.
    const again = await session.executeCommand('h_add');
    expect(again.status).toBe('noop');

    await session.undo();
    expect(session.getView().objects[0].atomCount).toBe(6);

    // Selection-scoped protonation only touches the selected residue.
    await session.executeCommand('select wat, resn HOH');
    await session.executeCommand('h_add wat');
    expect(session.getView().objects[0].atomCount).toBe(8);

    // The GUI API routes through the same command.
    await session.undo();
    await session.addHydrogens(objectId);
    expect(session.getView().objects[0].atomCount).toBe(15);
  });
});