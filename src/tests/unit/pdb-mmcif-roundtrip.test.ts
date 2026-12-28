/**
 * PR #28 regression suite: full-field PDB representability checks (AC1/AC2)
 * and lossless mmCIF round-trip serialization (AC3/AC4).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  canSerializeToPdb,
  serializeAtomsForRoundTrip,
  serializeAtomsToMmcif,
  serializeAtomsToPdb,
} from '@/commands/handlers/pymolOps';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import type { AtomBond, AtomRecord } from '@/domain/atoms';
import type { DomainState } from '@/domain/state';
import { StudioSession } from '@/stores/session';
import { syntheticMultiChainCif } from './helpers/syntheticMultiChainCif';
import ref from '../../../tests/fixtures/scientific/reference.json';

const fileIoMocks = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
vi.mock('@/app/fileIo', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/app/fileIo')>()),
  downloadBlob: fileIoMocks.downloadBlob,
}));

const readFixture = (relPath: string): string => readFileSync(resolve(process.cwd(), relPath), 'utf8');
const CIF_HINT = 'Use mmCIF instead (save <name>.cif).';

const objectsOf = (session: StudioSession) =>
  (session as unknown as { domain: DomainState }).domain.objects;

const bondPairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);
const bondPairSet = (bonds: ReadonlyArray<AtomBond>): Set<string> =>
  new Set(bonds.map((b) => bondPairKey(b.a, b.b)));

const sortedMultiset = (values: ReadonlyArray<string>): string[] => [...values].sort();

interface AtomSiteRow {
  group_PDB: string;
  label_asym_id: string;
  label_entity_id: string;
  label_seq_id: string;
  auth_seq_id: string;
  auth_asym_id: string;
}

/** Parse unquoted/simple-token _atom_site rows emitted by serializeAtomsToMmcif. */
function parseAtomSiteRows(cif: string): AtomSiteRow[] {
  const lines = cif.split('\n');
  const header: string[] = [];
  for (const line of lines) {
    if (line.startsWith('_atom_site.')) header.push(line.slice('_atom_site.'.length));
  }
  let lastHeaderIdx = -1;
  lines.forEach((line, idx) => {
    if (line.startsWith('_atom_site.')) lastHeaderIdx = idx;
  });
  const rows: AtomSiteRow[] = [];
  for (let i = lastHeaderIdx + 1; i < lines.length && lastHeaderIdx >= 0; i++) {
    const line = lines[i]!;
    if (!line || line.startsWith('#') || line.startsWith('loop_') || line.startsWith('_')) break;
    const tok = line.trim().split(/\s+/);
    const get = (name: string) => tok[header.indexOf(name)] ?? '';
    rows.push({
      group_PDB: get('group_PDB'),
      label_asym_id: get('label_asym_id'),
      label_entity_id: get('label_entity_id'),
      label_seq_id: get('label_seq_id'),
      auth_seq_id: get('auth_seq_id'),
      auth_asym_id: get('auth_asym_id'),
    });
  }
  return rows;
}

function assertMmcifEntityInvariants(cif: string): void {
  const rows = parseAtomSiteRows(cif);
  expect(rows.length).toBeGreaterThan(0);
  const entityByAsym = new Map<string, string>();
  const asymByEntity = new Map<string, string>();
  for (const r of rows) {
    const prevEntity = entityByAsym.get(r.label_asym_id);
    if (prevEntity !== undefined) expect(prevEntity).toBe(r.label_entity_id);
    entityByAsym.set(r.label_asym_id, r.label_entity_id);
    const prevAsym = asymByEntity.get(r.label_entity_id);
    if (prevAsym !== undefined) expect(prevAsym).toBe(r.label_asym_id);
    asymByEntity.set(r.label_entity_id, r.label_asym_id);
  }
  const seqByAsym = new Map<string, Set<number>>();
  for (const r of rows) {
    if (r.group_PDB === 'HETATM') {
      expect(r.label_seq_id).toBe('.');
      continue;
    }
    const s = seqByAsym.get(r.label_asym_id) ?? new Set<number>();
    s.add(Number(r.label_seq_id));
    seqByAsym.set(r.label_asym_id, s);
  }
  for (const seqs of seqByAsym.values()) {
    const nums = [...seqs].sort((a, b) => a - b);
    expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => i + 1));
  }
}

function mkAtom(partial: Partial<AtomRecord> = {}): AtomRecord {
  const chain = partial.chain ?? 'A';
  const resSeq = partial.resSeq ?? 10;
  const insCode = partial.insCode ?? '';
  const resi = partial.resi ?? `${resSeq}${insCode}`;
  const resn = partial.resn ?? 'ALA';
  const name = partial.name ?? 'CA';
  const altloc = partial.altloc ?? '';
  return {
    key: partial.key ?? `${chain}:${resi}:${resn}:${name}${altloc ? `:${altloc}` : ''}`,
    objectId: partial.objectId ?? 'obj',
    id: partial.id ?? 1,
    chain,
    resi,
    resSeq,
    insCode,
    resn,
    name,
    altloc,
    elem: partial.elem ?? 'C',
    x: partial.x ?? 0,
    y: partial.y ?? 0,
    z: partial.z ?? 0,
    isPolymer: partial.isPolymer ?? true,
    isSolvent: partial.isSolvent ?? false,
    isOrganic: partial.isOrganic ?? true,
    isHydrogen: partial.isHydrogen ?? false,
    residueKey: partial.residueKey ?? `${chain}|${resi}`,
    bfactor: partial.bfactor ?? 20,
    occupancy: partial.occupancy ?? 1,
    segi: partial.segi ?? '',
    ss: partial.ss ?? '',
    ...(partial.labelAsymId !== undefined ? { labelAsymId: partial.labelAsymId } : {}),
  };
}

async function captureSaveBlob(session: StudioSession, filename: string): Promise<string> {
  vi.stubGlobal('document', {});
  fileIoMocks.downloadBlob.mockClear();
  const outcome = await session.executeCommand(`save ${filename}`);
  expect(outcome.status).toBe('ok');
  const call = fileIoMocks.downloadBlob.mock.calls.find((c) => c[0] === filename);
  expect(call, `downloadBlob call for ${filename}`).toBeDefined();
  return (call![1] as Blob).text();
}

afterEach(() => {
  vi.unstubAllGlobals();
  fileIoMocks.downloadBlob.mockReset();
});

describe('PR #28: multi-character chain mmCIF identity and command round-trips', () => {
  it('rejects multi-character chains for PDB and preserves label_asym_id/entity/label_seq invariants in mmCIF', async () => {
    const loaded = await loadHeadlessStructure('multi', 'mmcif', syntheticMultiChainCif());
    expect(loaded.table.chains).toEqual(['AA', 'AB']);
    const asymIds = new Set(loaded.table.atoms.map((a) => a.labelAsymId));
    expect(asymIds).toEqual(new Set(['X1', 'X2', 'Z9', 'W9']));

    expect(canSerializeToPdb(loaded.table.atoms)).toBe(false);
    expect(() => serializeAtomsToPdb(loaded.table.atoms)).toThrow(CIF_HINT);

    const cif = serializeAtomsToMmcif(loaded.table.atoms, loaded.table.bonds);
    assertMmcifEntityInvariants(cif);
    const reparsed = await loadHeadlessStructure('multi-re', 'mmcif', cif);
    expect(reparsed.table.chains).toEqual(['AA', 'AB']);
    expect(reparsed.table.atoms).toHaveLength(loaded.table.atoms.length);
    expect(new Set(reparsed.table.atoms.map((a) => a.key))).toEqual(
      new Set(loaded.table.atoms.map((a) => a.key)),
    );
    expect(sortedMultiset(reparsed.table.atoms.map((a) => a.chain))).toEqual(
      sortedMultiset(loaded.table.atoms.map((a) => a.chain)),
    );
    expect(sortedMultiset(reparsed.table.atoms.map((a) => a.segi))).toEqual(
      sortedMultiset(loaded.table.atoms.map((a) => a.segi)),
    );
    for (const a of loaded.table.atoms) {
      expect(reparsed.table.byKey.get(a.key)?.isPolymer).toBe(a.isPolymer);
    }
    expect(bondPairSet(reparsed.table.bonds)).toEqual(bondPairSet(loaded.table.bonds));

    // serializeAtomsForRoundTrip falls back to mmCIF for PDB-unrepresentable atoms.
    const rt = serializeAtomsForRoundTrip(loaded.table.atoms, loaded.table.bonds);
    expect(rt.format).toBe('mmcif');
  });

  it('round-trips AA/AB chains through create, extract, remove and save commands without collapsing or losing keys', async () => {
    const cif = syntheticMultiChainCif();
    const session = new StudioSession();
    expect((await session.openPdbText(cif, 'multi.cif')).status).toBe('ok');
    const initial = objectsOf(session)[0]!;
    expect(initial.chains).toEqual(['AA', 'AB']);
    const sourceAAKeys = new Set(initial.atoms.filter((a) => a.chain === 'AA').map((a) => a.key));
    const sourceABKeys = new Set(initial.atoms.filter((a) => a.chain === 'AB').map((a) => a.key));
    expect(sourceAAKeys.size).toBe(11);
    expect(sourceABKeys.size).toBe(11);

    expect((await session.executeCommand('create dup, chain AA')).status).toBe('ok');
    let objs = objectsOf(session);
    const dup = objs.find((o) => o.name === 'dup')!;
    expect(dup).toBeDefined();
    expect(dup.chains).toEqual(['AA']);
    expect(dup.atoms.every((a) => a.chain === 'AA')).toBe(true);
    expect(new Set(dup.atoms.map((a) => a.key))).toEqual(sourceAAKeys);
    expect(dup.byKey.size).toBe(dup.atoms.length);

    expect((await session.executeCommand('extract ext, chain AB')).status).toBe('ok');
    objs = objectsOf(session);
    const ext = objs.find((o) => o.name === 'ext')!;
    expect(ext).toBeDefined();
    expect(ext.chains).toEqual(['AB']);
    expect(ext.atoms.every((a) => a.chain === 'AB')).toBe(true);
    expect(new Set(ext.atoms.map((a) => a.key))).toEqual(sourceABKeys);
    const remainingOrig = objs.find((o) => o.name === 'multi')!;
    expect(remainingOrig.chains).toEqual(['AA']);

    expect((await session.executeCommand('remove chain AA')).status).toBe('ok');
    objs = objectsOf(session);
    expect(objs.some((o) => o.name === 'ext')).toBe(true);
    for (const o of objs) {
      expect(o.chains).not.toContain('A');
      expect(o.atoms.every((a) => a.chain === 'AB')).toBe(true);
    }

    // Fresh session for save checks (save on multi-character chains).
    const saveSession = new StudioSession();
    await saveSession.openPdbText(cif, 'multi.cif');
    const origObj = objectsOf(saveSession)[0]!;
    const savedCif = await captureSaveBlob(saveSession, 'multi_out.cif');
    assertMmcifEntityInvariants(savedCif);
    const rt = await loadHeadlessStructure('multi-save-re', 'mmcif', savedCif);
    expect(rt.table.chains).toEqual(['AA', 'AB']);
    expect(rt.table.atoms).toHaveLength(origObj.atoms.length);
    expect(sortedMultiset(rt.table.atoms.map((a) => a.chain))).toEqual(
      sortedMultiset(origObj.atoms.map((a) => a.chain)),
    );
    expect(new Set(rt.table.atoms.map((a) => a.key))).toEqual(new Set(origObj.atoms.map((a) => a.key)));
    expect(bondPairSet(rt.table.bonds)).toEqual(bondPairSet(origObj.bonds));

    fileIoMocks.downloadBlob.mockClear();
    const pdbOutcome = await saveSession.executeCommand('save multi_out.pdb');
    expect(pdbOutcome.status).toBe('error');
    expect(pdbOutcome.message).toContain(CIF_HINT);
    expect(fileIoMocks.downloadBlob).not.toHaveBeenCalled();
  });

  it('round-trips 1CA2 via save out.cif preserving bond pair set and all 4 Zn coordination bonds', async () => {
    const ca2 = await loadHeadlessStructure('1ca2', 'pdb', readFixture(ref.sources['1ca2.pdb'].path));
    const session = new StudioSession();
    await session.openPdbText(serializeAtomsToMmcif(ca2.table.atoms, ca2.table.bonds), '1ca2.cif');
    const obj = objectsOf(session)[0]!;
    const savedCif = await captureSaveBlob(session, 'out.cif');
    assertMmcifEntityInvariants(savedCif);
    const rt = await loadHeadlessStructure('1ca2-save-re', 'mmcif', savedCif);
    expect(rt.table.atoms).toHaveLength(obj.atoms.length);
    expect(bondPairSet(rt.table.bonds)).toEqual(bondPairSet(obj.bonds));

    const zn = rt.table.atoms.find((a) => a.elem === 'ZN')!;
    const znNeighbors = new Set(
      rt.table.bonds
        .filter((b) => b.a === zn.key || b.b === zn.key)
        .map((b) => (b.a === zn.key ? b.b : b.a)),
    );
    const expectedNeighbors = [
      rt.table.atoms.find((a) => a.chain === 'A' && a.resSeq === 94 && a.resn === 'HIS' && a.name === 'NE2')!.key,
      rt.table.atoms.find((a) => a.chain === 'A' && a.resSeq === 96 && a.resn === 'HIS' && a.name === 'NE2')!.key,
      rt.table.atoms.find((a) => a.chain === 'A' && a.resSeq === 119 && a.resn === 'HIS' && a.name === 'ND1')!.key,
      rt.table.atoms.find((a) => a.chain === 'A' && a.resSeq === 263 && a.resn === 'HOH' && a.name === 'O')!.key,
    ];
    expect([...znNeighbors].sort()).toEqual([...expectedNeighbors].sort());
  });

  it('preserves per-atom label_asym_id on real 1hsg.cif round-trip', async () => {
    const hsg = await loadHeadlessStructure('1hsg', 'mmcif', readFixture(ref.sources['1hsg.cif'].path));
    const cif = serializeAtomsToMmcif(hsg.table.atoms, hsg.table.bonds);
    assertMmcifEntityInvariants(cif);
    const rt = await loadHeadlessStructure('1hsg-re', 'mmcif', cif);
    expect(rt.table.atoms).toHaveLength(hsg.table.atoms.length);
    for (const a of hsg.table.atoms) {
      const b = rt.table.byKey.get(a.key);
      expect(b, a.key).toBeDefined();
      expect(b!.segi).toBe(a.segi);
      expect(b!.chain).toBe(a.chain);
    }
  });

  it('assigns distinct contiguous label_seq_id to insertion-code monomers without spurious cross-residue bonds', async () => {
    const atoms: AtomRecord[] = [];
    const bonds: AtomBond[] = [];
    const pushRes = (ins: string, dx: number) => {
      const keys = ['N', 'CA', 'C', 'O'].map((n) => `A:10${ins}:ALA:${n}`);
      atoms.push(
        mkAtom({ key: keys[0], name: 'N', elem: 'N', insCode: ins, x: dx, y: 0, z: 0 }),
        mkAtom({ key: keys[1], name: 'CA', elem: 'C', insCode: ins, x: dx + 1.45, y: 0.2, z: 0 }),
        mkAtom({ key: keys[2], name: 'C', elem: 'C', insCode: ins, x: dx + 2.4, y: 1.1, z: 0 }),
        mkAtom({ key: keys[3], name: 'O', elem: 'O', insCode: ins, x: dx + 2.5, y: 2.2, z: 0 }),
      );
      bonds.push(
        { a: keys[0]!, b: keys[1]!, order: 1 },
        { a: keys[1]!, b: keys[2]!, order: 1 },
        { a: keys[2]!, b: keys[3]!, order: 2 },
      );
    };
    pushRes('', 0);
    pushRes('A', 6); // C of 10 at x=2.4 and N of 10A at x=6.0 are 3.6 Å apart (no peptide bond).

    const cif = serializeAtomsToMmcif(atoms, bonds);
    assertMmcifEntityInvariants(cif);
    const rows = parseAtomSiteRows(cif).filter((r) => r.auth_seq_id === '10');
    const seq10 = new Set(rows.filter((_, i) => i < 4).map((r) => r.label_seq_id));
    const seq10A = new Set(rows.slice(4).map((r) => r.label_seq_id));
    expect(seq10.size).toBe(1);
    expect(seq10A.size).toBe(1);
    expect([...seq10][0]).not.toBe([...seq10A][0]);

    const rt = await loadHeadlessStructure('ins-re', 'mmcif', cif);
    expect(rt.table.atoms).toHaveLength(8);
    expect(bondPairSet(rt.table.bonds)).toEqual(bondPairSet(bonds));
    const monomer1 = new Set(atoms.slice(0, 4).map((a) => a.key));
    for (const b of rt.table.bonds) {
      const cross = monomer1.has(b.a) !== monomer1.has(b.b);
      expect(cross).toBe(false);
    }
  });
});

describe('PR #28: PDB field-width and projection uniqueness limits', () => {
  it('rejects field overflows with explicit .cif guidance', () => {
    const cases: Array<{ label: string; atom: AtomRecord }> = [
      { label: 'multi-char chain', atom: mkAtom({ chain: 'AA', key: 'AA:10:ALA:CA' }) },
      { label: 'blank chain', atom: mkAtom({ chain: ' ', key: ' :10:ALA:CA' }) },
      { label: 'non-ASCII chain', atom: mkAtom({ chain: 'é', key: 'é:10:ALA:CA' }) },
      { label: '5+ char atom name', atom: mkAtom({ name: 'LONGNAME' }) },
      { label: '4+ char resn', atom: mkAtom({ resn: 'LONGRES' }) },
      { label: '2-char altloc', atom: mkAtom({ altloc: 'AB' }) },
      { label: '2-char insCode', atom: mkAtom({ insCode: 'AB' }) },
      { label: 'negative coord overflow', atom: mkAtom({ x: -1234.567 }) },
      { label: 'positive coord overflow', atom: mkAtom({ x: 10000 }) },
      { label: 'bfactor 1000 overflow', atom: mkAtom({ bfactor: 1000 }) },
      { label: 'bfactor -100 overflow', atom: mkAtom({ bfactor: -100 }) },
      { label: 'occupancy overflow', atom: mkAtom({ occupancy: 1000 }) },
      { label: 'NaN coord', atom: mkAtom({ x: Number.NaN }) },
      { label: 'Infinity bfactor', atom: mkAtom({ bfactor: Number.POSITIVE_INFINITY }) },
      { label: 'resSeq > 9999', atom: mkAtom({ resSeq: 10000 }) },
      { label: 'resSeq < -999', atom: mkAtom({ resSeq: -1000 }) },
    ];
    for (const { label, atom } of cases) {
      expect(canSerializeToPdb([atom]), label).toBe(false);
      expect(() => serializeAtomsToPdb([atom]), label).toThrow(CIF_HINT);
    }
  });

  it('rejects PDB projection collisions even when every field fits individually', () => {
    const a1 = mkAtom({ resn: 'ALA', key: 'A:10:ALA:CA' });
    const a2 = mkAtom({ resn: 'GLY', key: 'A:10:GLY:CA' });
    expect(canSerializeToPdb([a1])).toBe(true);
    expect(canSerializeToPdb([a2])).toBe(true);
    expect(canSerializeToPdb([a1, a2])).toBe(false);
    expect(() => serializeAtomsToPdb([a1, a2])).toThrow(/projection collision/i);
    expect(() => serializeAtomsToPdb([a1, a2])).toThrow(CIF_HINT);
  });

  it('accepts boundary-width fields and round-trips coordinates/bfactors within tolerance', async () => {
    const ok = [
      mkAtom({ name: 'ABCD', resn: 'ABC', x: 9999.9994, y: -999.999, z: 0.0004, bfactor: 999.99, resSeq: 9999 }),
      mkAtom({ name: 'N', resn: 'ALA', x: -0.0004, y: 1.2345, z: -12.3456, bfactor: -99.99, resSeq: -999 }),
    ];
    expect(canSerializeToPdb(ok)).toBe(true);
    const pdb = serializeAtomsToPdb(ok);
    const rt = await loadHeadlessStructure('bounds', 'pdb', pdb);
    expect(rt.table.atoms).toHaveLength(2);
    for (const a of ok) {
      const b = rt.table.atoms.find((r) => Math.abs(r.x - a.x) < 0.001 && Math.abs(r.y - a.y) < 0.001)!;
      expect(b).toBeDefined();
      // Mol* stores coordinates as float32 (~0.001 Å quantization near 1e4) on top of 8.3f rounding.
      expect(Math.abs(b.x - a.x)).toBeLessThan(0.0015);
      expect(Math.abs(b.y - a.y)).toBeLessThan(0.0015);
      expect(Math.abs(b.z - a.z)).toBeLessThan(0.0015);
      expect(Math.abs(b.bfactor - a.bfactor)).toBeLessThanOrEqual(0.005);
    }
  });
});
