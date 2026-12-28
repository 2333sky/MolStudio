/**
 * PR #24 (minimal safe coordination-aware h_add) and #31 AC2 real-structure
 * regression matrix. All H assertions use real `computeHydrogens` placements or
 * post-command `object.atoms` / `object.bonds` (re-read after each command because
 * `executeCommand` replaces `session.domain`).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { loadHeadlessStructure } from '@/engine/molstarCore';
import { parsePdbStructureFallback } from '@/domain/pdb';
import { addHydrogensToSource } from '@/domain/sourceTransform';
import { createDomainObject, emptyDomain, type DomainState } from '@/domain/state';
import type { AtomBond, AtomRecord } from '@/domain/atoms';
import { computeHydrogens, findMetalCoordinatingDonors } from '@/tools/hydrogens';
import { serializeAtomsToMmcif } from '@/commands/handlers/pymolOps';
import { createSelectionEvalContext, evaluateSelectionText } from '@/selection/evaluate';
import { selectionSize } from '@/domain/atoms';
import { StudioSession } from '@/stores/session';
import { syntheticMultiChainCif } from './helpers/syntheticMultiChainCif';
import ref from '../../../tests/fixtures/scientific/reference.json';

const readFixture = (relPath: string): string => readFileSync(resolve(process.cwd(), relPath), 'utf8');
const objectsOf = (session: StudioSession) =>
  (session as unknown as { domain: DomainState }).domain.objects;

const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function angleDeg(a: { x: number; y: number; z: number }, vertex: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  const u = [a.x - vertex.x, a.y - vertex.y, a.z - vertex.z];
  const v = [b.x - vertex.x, b.y - vertex.y, b.z - vertex.z];
  const dot = u[0]! * v[0]! + u[1]! * v[1]! + u[2]! * v[2]!;
  const nu = Math.hypot(u[0]!, u[1]!, u[2]!);
  const nv = Math.hypot(v[0]!, v[1]!, v[2]!);
  return (Math.acos(dot / (nu * nv)) * 180) / Math.PI;
}

const pdbRow = (
  serial: number, name: string, resn: string, chain: string, resi: string,
  x: number, y: number, z: number, elem: string, het = false,
): string =>
  `${het ? 'HETATM' : 'ATOM  '}${String(serial).padStart(5)} ` +
  `${name.length >= 4 ? name.slice(0, 4) : ` ${name.padEnd(3)}`} ${resn.padStart(3)} ${chain}${resi.padStart(4)}    ` +
  `${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00          ${elem.padStart(2)}`;

describe('PR #24: 1CA2 coordination-aware computeHydrogens placements (Step 4.1)', () => {
  it('produces identical per-atom placements with or without Zn bonds and correct HIS/water/Cys microstates', async () => {
    const loaded = await loadHeadlessStructure('1ca2', 'pdb', readFixture(ref.sources['1ca2.pdb'].path));
    const atoms = loaded.table.atoms;
    const byKey = loaded.table.byKey;
    const zn = byKey.get('A:262:ZN:ZN');
    expect(zn).toBeDefined();

    const plWithZnBonds = computeHydrogens(atoms, loaded.table.bonds);
    const nonZnBonds = loaded.table.bonds.filter(
      (b) => byKey.get(b.a)?.elem !== 'ZN' && byKey.get(b.b)?.elem !== 'ZN',
    );
    const plWithoutZnBonds = computeHydrogens(atoms, nonZnBonds);

    const sig = (h: { parentKey: string; name: string; x: number; y: number; z: number }) =>
      `${h.parentKey}|${h.name}|${h.x.toFixed(4)}|${h.y.toFixed(4)}|${h.z.toFixed(4)}`;
    expect(plWithZnBonds.map(sig).sort()).toEqual(plWithoutZnBonds.map(sig).sort());
    expect(new Set(plWithZnBonds.map((h) => h.parentKey))).toEqual(
      new Set(plWithoutZnBonds.map((h) => h.parentKey)),
    );

    const on = (resSeq: number, parentName: string, resn = 'HIS') =>
      plWithZnBonds.filter((h) => h.chain === 'A' && h.resSeq === resSeq && h.resn === resn && h.parentName === parentName);

    // HIS94 / HIS96: NE2 coordinates Zn -> ND1 gets HD1, NE2 gets 0 H.
    for (const r of [94, 96]) {
      const nd1 = on(r, 'ND1');
      expect(nd1).toHaveLength(1);
      expect(nd1[0]!.name).toBe('HD1');
      expect(on(r, 'NE2')).toHaveLength(0);
      expect(dist(nd1[0]!, zn!)).toBeGreaterThan(3.0);
    }
    // HIS119: ND1 coordinates Zn -> ND1 0 H, NE2 gets HE2.
    expect(on(119, 'ND1')).toHaveLength(0);
    const ne2_119 = on(119, 'NE2');
    expect(ne2_119).toHaveLength(1);
    expect(ne2_119[0]!.name).toBe('HE2');

    // Coordinating HOH263: O gets H1, H2 at 104.5° ± 3°, pointing away from Zn.
    const wH = on(263, 'O', 'HOH');
    expect(wH.map((h) => h.name).sort()).toEqual(['H1', 'H2']);
    const ow = byKey.get('A:263:HOH:O')!;
    const hohAngle = angleDeg(wH[0]!, ow, wH[1]!);
    expect(Math.abs(hohAngle - 104.5)).toBeLessThanOrEqual(3.0);
    for (const h of wH) expect(dist(h, zn!)).toBeGreaterThan(1.8);

    // Every newly added H stays > 1.8 Å from the non-parent metal Zn.
    const minHZn = Math.min(...plWithZnBonds.map((h) => dist(h, zn!)));
    expect(minHZn).toBeGreaterThan(1.8);

    // Non-coordinating HIS10 (NE2–Zn distance > 4 Å) unchanged: NE2 HE2, ND1 0 H.
    const ne2H10 = atoms.find((a) => a.chain === 'A' && a.resSeq === 10 && a.resn === 'HIS' && a.name === 'NE2')!;
    expect(dist(ne2H10, zn!)).toBeGreaterThan(4.0);
    expect(findMetalCoordinatingDonors(atoms).has(ne2H10.key)).toBe(false);
    const h10ne2 = on(10, 'NE2');
    expect(h10ne2).toHaveLength(1);
    expect(h10ne2[0]!.name).toBe('HE2');
    expect(on(10, 'ND1')).toHaveLength(0);

    // Non-coordinating CYS206 SG keeps 1 H named HG.
    const cys206SG = atoms.find((a) => a.chain === 'A' && a.resSeq === 206 && a.resn === 'CYS' && a.name === 'SG')!;
    expect(dist(cys206SG, zn!)).toBeGreaterThan(5);
    const cysH = on(206, 'SG', 'CYS');
    expect(cysH).toHaveLength(1);
    expect(cysH[0]!.name).toBe('HG');
  });
});

describe('PR #24: metal-coordinating Cys and dual-coordinating His edge cases (Step 4.2)', () => {
  const cysResidueRows = (startSerial: number, resi: string, dz: number): string[] => [
    pdbRow(startSerial, 'N', 'CYS', 'A', resi, 0, 0, dz, 'N'),
    pdbRow(startSerial + 1, 'CA', 'CYS', 'A', resi, 1.45, 0.1, dz, 'C'),
    pdbRow(startSerial + 2, 'C', 'CYS', 'A', resi, 2.75, 1.25, dz + 0.2, 'C'),
    pdbRow(startSerial + 3, 'O', 'CYS', 'A', resi, 3.85, 1.5, dz + 0.25, 'O'),
    pdbRow(startSerial + 4, 'CB', 'CYS', 'A', resi, 2.1, -1.2, dz, 'C'),
    pdbRow(startSerial + 5, 'SG', 'CYS', 'A', resi, 2.3, -3.0, dz, 'S'),
  ];
  const CYS_PDB = [
    ...cysResidueRows(1, '10', 0),
    pdbRow(7, 'ZN', 'ZN', 'A', '1', 2.3, -0.7, 0, 'ZN', true),
    ...cysResidueRows(8, '20', 30),
    pdbRow(14, 'ZN', 'ZN', 'A', '2', 2.3, 2.0, 30, 'ZN', true),
  ].join('\n') + '\nEND\n';

  it('leaves coordinating Cys SG unprotonated (thiolate assumption + warning) and protonates non-coordinating SG', async () => {
    const loaded = await loadHeadlessStructure('cys', 'pdb', CYS_PDB);
    const atoms = loaded.table.atoms;
    const sg10 = atoms.find((a) => a.resSeq === 10 && a.name === 'SG')!;
    const zn1 = atoms.find((a) => a.elem === 'ZN' && a.resSeq === 1)!;
    const sgZnBefore = dist(sg10, zn1);
    expect(sgZnBefore).toBeGreaterThanOrEqual(2.25);
    expect(sgZnBefore).toBeLessThanOrEqual(2.35);

    const warnings: string[] = [];
    const pl = computeHydrogens(atoms, loaded.table.bonds, undefined, undefined, { warnings });
    expect(pl.filter((h) => h.parentName === 'SG' && h.resSeq === 10)).toHaveLength(0);
    const sg20H = pl.filter((h) => h.parentName === 'SG' && h.resSeq === 20);
    expect(sg20H).toHaveLength(1);
    expect(sg20H[0]!.name).toBe('HG');
    expect(warnings.some((w) => /thiolate/i.test(w) && w.includes('CYS'))).toBe(true);
    // Input atom coordinates / SG–Zn geometry not mutated.
    expect(dist(sg10, zn1)).toBeCloseTo(sgZnBefore, 6);

    // Command-level: same SG H counts and thiolate warning via CommandRunResult.warnings.
    // (Note: headless PDB session bonds come from parsePdbStructureFallback and omit
    // metal bonds by design; Zn bond preservation is asserted on the mmCIF path below.)
    const session = new StudioSession();
    await session.openPdbText(CYS_PDB, 'cys.pdb');
    const r = await session.executeCommand('h_add');
    expect(r.status).toBe('ok');
    expect((r.warnings ?? []).some((w) => /thiolate/i.test(w))).toBe(true);
    const obj = objectsOf(session)[0]!;
    const sg10After = obj.atoms.find((a) => a.resSeq === 10 && a.name === 'SG')!;
    const sg20After = obj.atoms.find((a) => a.resSeq === 20 && a.name === 'SG')!;
    const neighborsOf = (key: string) => {
      const keys = new Set(
        obj.bonds.filter((b) => b.a === key || b.b === key).map((b) => (b.a === key ? b.b : b.a)),
      );
      return obj.atoms.filter((a) => keys.has(a.key));
    };
    expect(neighborsOf(sg10After.key).filter((a) => a.elem === 'H')).toHaveLength(0);
    const sg20HNeighbors = neighborsOf(sg20After.key).filter((a) => a.elem === 'H');
    expect(sg20HNeighbors).toHaveLength(1);
    expect(sg20HNeighbors[0]!.name).toBe('HG');
  });

  it('handles dual ND1+NE2 coordinating His conservatively (both 0 H) with a clear warning', async () => {
    const HIS_PDB = [
      pdbRow(1, 'N', 'HIS', 'A', '5', 0, 0, 0, 'N'),
      pdbRow(2, 'CA', 'HIS', 'A', '5', 1.45, 0, 0, 'C'),
      pdbRow(3, 'CB', 'HIS', 'A', '5', 2.2, 1.4, 0, 'C'),
      pdbRow(4, 'CG', 'HIS', 'A', '5', 3.6, 1.3, 0.2, 'C'),
      pdbRow(5, 'ND1', 'HIS', 'A', '5', 4.2, 2.5, 0, 'N'),
      pdbRow(6, 'CD2', 'HIS', 'A', '5', 4.4, 0.2, 0.5, 'C'),
      pdbRow(7, 'CE1', 'HIS', 'A', '5', 5.5, 2.4, 0.2, 'C'),
      pdbRow(8, 'NE2', 'HIS', 'A', '5', 5.6, 1.1, 0.5, 'N'),
      pdbRow(9, 'ZN', 'ZN', 'A', '1', 4.2, 4.6, 0, 'ZN', true),
      pdbRow(10, 'ZN', 'ZN', 'A', '2', 5.6, 3.2, 0.5, 'ZN', true),
    ].join('\n') + '\nEND\n';

    const loaded = await loadHeadlessStructure('his', 'pdb', HIS_PDB);
    const warnings: string[] = [];
    const pl = computeHydrogens(loaded.table.atoms, loaded.table.bonds, undefined, undefined, { warnings });
    expect(pl.filter((h) => h.parentName === 'ND1' || h.parentName === 'NE2')).toHaveLength(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/both ND1 and NE2 metal-coordinating/);

    const session = new StudioSession();
    await session.openPdbText(HIS_PDB, 'his.pdb');
    const r = await session.executeCommand('h_add');
    expect(r.status).toBe('ok');
    expect((r.warnings ?? []).some((w) => /both ND1 and NE2 metal-coordinating/.test(w))).toBe(true);
    const obj = objectsOf(session)[0]!;
    expect(obj.atoms.filter((a) => a.elem === 'H' && (a.name === 'HD1' || a.name === 'HE2'))).toHaveLength(0);
  });
});

describe('PR #31 AC2: 1CA2 metalloprotein selector regression with Mol* bond graph (Step 4.3)', () => {
  it('matches exact neighbor/bound_to key sets for Zn and coordinating water on the fallback atom table', async () => {
    const text = readFixture(ref.sources['1ca2.pdb'].path);
    const objectId = '1ca2';
    const parsed = parsePdbStructureFallback(text, objectId);
    const mol = await loadHeadlessStructure(objectId, 'pdb', text);

    const norm = (v: string | undefined): string => {
      const t = (v ?? '').trim();
      return t === '.' || t === '?' ? '' : t;
    };
    const sig = (a: { chain: string; resSeq: number; insCode?: string; name: string; altloc?: string }) =>
      `${a.chain}|${a.resSeq}|${norm(a.insCode)}|${a.name.trim()}|${norm(a.altloc)}`;
    const queues = new Map<string, string[]>();
    for (const a of parsed.table.atoms) {
      const q = queues.get(sig(a)) ?? [];
      q.push(a.key);
      queues.set(sig(a), q);
    }
    const mappedKey = new Map<string, string>();
    for (const a of mol.table.atoms) {
      const q = queues.get(sig(a));
      const key = q?.shift();
      if (!key) throw new Error(`No fallback atom for ${a.key}`);
      mappedKey.set(a.key, key);
    }
    const mappedBonds: AtomBond[] = mol.table.bonds.map((b) => ({
      a: mappedKey.get(b.a)!,
      b: mappedKey.get(b.b)!,
      ...(b.order !== undefined ? { order: b.order } : {}),
      ...(b.aromatic ? { aromatic: true } : {}),
    }));
    const { object } = createDomainObject({
      id: objectId,
      name: objectId,
      format: 'pdb',
      sourceText: text,
      info: { ...parsed, warnings: parsed.warnings, bonds: mappedBonds },
    });
    const state = emptyDomain();
    state.objects.push(object);
    const ctx = createSelectionEvalContext(state);

    const expectedZnNeighbors = ['A:119:HIS:ND1', 'A:263:HOH:O', 'A:94:HIS:NE2', 'A:96:HIS:NE2'];
    for (const expr of ['neighbor (elem ZN)', 'bound_to (elem ZN)']) {
      const sel = evaluateSelectionText(expr, ctx);
      expect(selectionSize(sel)).toBe(4);
      expect([...(sel.get(objectId) ?? [])].sort()).toEqual(expectedZnNeighbors);
    }
    for (const expr of ['neighbor (resn HOH and resi 263)', 'bound_to (resn HOH and resi 263)']) {
      const sel = evaluateSelectionText(expr, ctx);
      expect(selectionSize(sel)).toBe(1);
      expect([...(sel.get(objectId) ?? [])]).toEqual(['A:262:ZN:ZN']);
    }
  });
});

describe('PR #24: 193L altloc A/B hydrogen isolation (Step 4.4)', () => {
  it('parents each H to its matching altloc conformer and keeps reparse bonds altloc-isolated', async () => {
    const pdbText = readFixture(ref.sources['193l.pdb'].path);
    const loaded = await loadHeadlessStructure('193l', 'pdb', pdbText);
    const byKey = loaded.table.byKey;
    const pl = computeHydrogens(loaded.table.atoms, loaded.table.bonds);

    expect(pl.filter((h) => h.altloc === 'A').length).toBeGreaterThan(0);
    expect(pl.filter((h) => h.altloc === 'B').length).toBeGreaterThan(0);
    for (const h of pl) {
      const parent = byKey.get(h.parentKey);
      expect(parent, h.parentKey).toBeDefined();
      expect(h.altloc ?? '').toBe(parent!.altloc ?? '');
    }

    const appended = addHydrogensToSource('pdb', pdbText, pl);
    const reloaded = await loadHeadlessStructure('193l-h', 'pdb', appended.text);
    expect(reloaded.table.atoms).toHaveLength(loaded.table.atoms.length + pl.length);
    const adj = new Map<string, string[]>();
    for (const b of reloaded.table.bonds) {
      adj.set(b.a, [...(adj.get(b.a) ?? []), b.b]);
      adj.set(b.b, [...(adj.get(b.b) ?? []), b.a]);
    }
    for (const h of reloaded.table.atoms) {
      if (h.elem !== 'H') continue;
      for (const nKey of adj.get(h.key) ?? []) {
        const n = byKey.get(nKey) ?? reloaded.table.byKey.get(nKey)!;
        expect(
          !h.altloc || !n.altloc || h.altloc === n.altloc,
          `cross-altloc bond ${h.key} (${h.altloc}) -> ${n.key} (${n.altloc})`,
        ).toBe(true);
      }
    }
  });
});

describe('PR #24: h_add command-level topology, positions, idempotence and Zn bond preservation (Step 4.5)', () => {
  it('preserves Zn coordination bonds, exact HIS/water H neighbor names, and returns noop on second h_add (1CA2 mmCIF)', async () => {
    const ca2 = await loadHeadlessStructure('1ca2', 'pdb', readFixture(ref.sources['1ca2.pdb'].path));
    const cif = serializeAtomsToMmcif(ca2.table.atoms, ca2.table.bonds);
    const session = new StudioSession();
    await session.openPdbText(cif, '1ca2.cif');

    const before = objectsOf(session)[0]!;
    const znAtom = before.atoms.find((a) => a.elem === 'ZN' && a.chain === 'A')!;
    const isZnBond = (b: AtomBond) => b.a === znAtom.key || b.b === znAtom.key;
    const znBondInfo = (bonds: ReadonlyArray<AtomBond>) =>
      bonds
        .filter(isZnBond)
        .map((b) => ({
          pair: b.a < b.b ? `${b.a}|${b.b}` : `${b.b}|${b.a}`,
          order: b.order ?? 1,
          aromatic: Boolean(b.aromatic),
        }))
        .sort((x, y) => x.pair.localeCompare(y.pair));
    expect(znBondInfo(before.bonds)).toHaveLength(4);

    const r1 = await session.executeCommand('h_add');
    expect(r1.status).toBe('ok');
    const next = objectsOf(session)[0]!;

    const hNeighborNames = (resSeq: number, parentName: string, resn: string): string[] => {
      const parent = next.atoms.find(
        (a) => a.chain === 'A' && a.resSeq === resSeq && a.resn === resn && a.name === parentName,
      );
      expect(parent, `parent ${resn} ${resSeq} ${parentName}`).toBeDefined();
      const neighborKeys = new Set(
        next.bonds
          .filter((b) => b.a === parent!.key || b.b === parent!.key)
          .map((b) => (b.a === parent!.key ? b.b : b.a)),
      );
      return next.atoms
        .filter((a) => neighborKeys.has(a.key) && a.elem === 'H')
        .map((a) => a.name)
        .sort();
    };

    expect(hNeighborNames(94, 'NE2', 'HIS')).toEqual([]);
    expect(hNeighborNames(94, 'ND1', 'HIS')).toEqual(['HD1']);
    expect(hNeighborNames(96, 'NE2', 'HIS')).toEqual([]);
    expect(hNeighborNames(96, 'ND1', 'HIS')).toEqual(['HD1']);
    expect(hNeighborNames(119, 'ND1', 'HIS')).toEqual([]);
    expect(hNeighborNames(119, 'NE2', 'HIS')).toEqual(['HE2']);
    expect(hNeighborNames(263, 'O', 'HOH')).toEqual(['H1', 'H2']);

    // Position checks on post-command object: HD1 within N-H length and far from Zn; water angle.
    const znAfter = next.atoms.find((a) => a.elem === 'ZN' && a.chain === 'A')!;
    for (const r of [94, 96]) {
      const nd1 = next.atoms.find((a) => a.chain === 'A' && a.resSeq === r && a.name === 'ND1')!;
      const hd1 = next.atoms.find((a) => a.elem === 'H' && a.name === 'HD1' && a.chain === 'A' && a.resSeq === r)!;
      expect(dist(nd1, hd1)).toBeGreaterThan(0.9);
      expect(dist(nd1, hd1)).toBeLessThan(1.15);
      expect(dist(hd1, znAfter)).toBeGreaterThan(3.0);
    }
    const ow = next.atoms.find((a) => a.chain === 'A' && a.resSeq === 263 && a.name === 'O')!;
    const whs = next.atoms.filter(
      (a) => a.elem === 'H' && a.resSeq === 263 && dist(a, ow) < 1.2,
    );
    expect(whs).toHaveLength(2);
    expect(Math.abs(angleDeg(whs[0]!, ow, whs[1]!) - 104.5)).toBeLessThanOrEqual(3.0);

    // Zn coordination topology preserved on nextObject.bonds.
    expect(znBondInfo(next.bonds)).toEqual(znBondInfo(before.bonds));

    const countAfterFirst = next.atoms.length;
    const r2 = await session.executeCommand('h_add');
    expect(r2.status).toBe('noop');
    expect(objectsOf(session)[0]!.atoms.length).toBe(countAfterFirst);
  });

  it('runs h_add on synthetic multi-character chain mmCIF preserving chain identity and noop idempotence', async () => {
    const session = new StudioSession();
    await session.openPdbText(syntheticMultiChainCif(), 'multi.cif');
    const before = objectsOf(session)[0]!;
    expect(before.chains).toEqual(['AA', 'AB']);

    const r1 = await session.executeCommand('h_add');
    expect(r1.status).toBe('ok');
    const next = objectsOf(session)[0]!;
    expect(next.chains).toEqual(['AA', 'AB']);
    expect(next.atoms.some((a) => a.elem === 'H' && a.chain === 'AA')).toBe(true);
    expect(next.atoms.some((a) => a.elem === 'H' && a.chain === 'AB')).toBe(true);
    expect(new Set(next.atoms.map((a) => a.key)).size).toBe(next.atoms.length);
    expect(next.byKey.size).toBe(next.atoms.length);

    const r2 = await session.executeCommand('h_add');
    expect(r2.status).toBe('noop');
    expect(objectsOf(session)[0]!.atoms.length).toBe(next.atoms.length);
  });
});
