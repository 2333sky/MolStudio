import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  finalizeAtoms,
  isCovalentBond,
  isMetalCoordinationBond,
  type AtomBond,
  type AtomRecord,
  type RawAtom,
} from '@/domain/atoms';
import { mergePreservedBonds } from '@/domain/bondMerge';
import { createDomainObject, emptyDomain, structureSignature, type DomainObject, type DomainState } from '@/domain/state';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  SelectionError,
  type SelectionSourceObject,
} from '@/selection/evaluate';
import { serializeAtomsToMmcif } from '@/commands/handlers/pymolOps';
import { buildAdjacency } from '@/commands/handlers/analysis';
import { computeHydrogens } from '@/tools/hydrogens';
import { perceiveCoordination } from '@/tools/protonation';
import { StudioSession } from '@/stores/session';
import { selectionSize } from '@/domain/atoms';

const ROOT = process.cwd();
const HHB_PATH = 'tests/fixtures/selection/4hhb.pdb';
const CA2_PATH = 'tests/fixtures/scientific/1ca2.pdb';

let hhbText = '';
let ca2PdbText = '';
let hhbLoaded: Awaited<ReturnType<typeof loadHeadlessStructure>>;
let ca2Loaded: Awaited<ReturnType<typeof loadHeadlessStructure>>;
let ca2CifText = '';

beforeAll(async () => {
  hhbText = readFileSync(resolve(ROOT, HHB_PATH), 'utf8');
  ca2PdbText = readFileSync(resolve(ROOT, CA2_PATH), 'utf8');
  [hhbLoaded, ca2Loaded] = await Promise.all([
    loadHeadlessStructure('4hhb', 'pdb', hhbText),
    loadHeadlessStructure('1ca2', 'pdb', ca2PdbText),
  ]);
  ca2CifText = serializeAtomsToMmcif(ca2Loaded.table.atoms, ca2Loaded.table.bonds);
});

function domainObjectFromTable(
  id: string,
  format: 'pdb' | 'mmcif',
  sourceText: string,
  table: { atoms: AtomRecord[]; byKey: Map<string, AtomRecord>; chains: string[]; residueCount: number; bonds: AtomBond[] },
  bonds: ReadonlyArray<AtomBond> = table.bonds,
): DomainObject {
  return {
    id,
    name: id,
    format,
    sourceText,
    revision: 1,
    atoms: table.atoms,
    byKey: table.byKey,
    bonds,
    chains: table.chains,
    residueCount: table.residueCount,
    hasLigand: table.atoms.some((a) => a.isOrganic),
    hasPlddt: false,
    ligandInstances: [],
  };
}

function stateWith(objects: DomainObject[]): DomainState {
  const state = emptyDomain();
  state.objects.push(...objects);
  return state;
}

function keysOf(sel: Map<string, Set<string>>, objId: string): Set<string> {
  return new Set(sel.get(objId) ?? []);
}

/** Independent reference BFS over explicitly supplied edges. */
function referenceBfs(bonds: ReadonlyArray<AtomBond>, seeds: Iterable<string>): Set<string> {
  const adj = new Map<string, string[]>();
  for (const b of bonds) {
    const la = adj.get(b.a) ?? [];
    la.push(b.b);
    adj.set(b.a, la);
    const lb = adj.get(b.b) ?? [];
    lb.push(b.a);
    adj.set(b.b, lb);
  }
  const visited = new Set<string>(seeds);
  const queue = [...visited];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited;
}

function coordinationBonds<T extends { kind?: AtomBond['kind'] }>(bonds: ReadonlyArray<T>): T[] {
  return bonds.filter((b) => isMetalCoordinationBond(b));
}

const CA2_ZN_DONOR_KEYS = new Set([
  'A:94:HIS:NE2',
  'A:96:HIS:NE2',
  'A:119:HIS:ND1',
  'A:263:HOH:O',
]);
const CA2_ZN_KEY = 'A:262:ZN:ZN';

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function makeAtom(partial: Partial<AtomRecord> & Pick<AtomRecord, 'key' | 'name' | 'x' | 'y' | 'z'>): AtomRecord {
  const chain = partial.chain ?? 'A';
  const resi = partial.resi ?? '1';
  const resn = partial.resn ?? 'ALA';
  return {
    objectId: partial.objectId ?? 'syn',
    id: partial.id ?? 1,
    chain,
    resi,
    resSeq: partial.resSeq ?? Number.parseInt(resi, 10),
    insCode: partial.insCode ?? '',
    resn,
    name: partial.name,
    altloc: partial.altloc ?? '',
    elem: partial.elem ?? 'C',
    x: partial.x,
    y: partial.y,
    z: partial.z,
    isPolymer: partial.isPolymer ?? true,
    isSolvent: partial.isSolvent ?? false,
    isOrganic: partial.isOrganic ?? false,
    isHydrogen: partial.isHydrogen ?? partial.elem === 'H',
    residueKey: partial.residueKey ?? `${chain}|${resi}`,
    bfactor: partial.bfactor ?? 0,
    occupancy: partial.occupancy ?? 1,
    segi: partial.segi ?? '',
    ss: partial.ss ?? '',
    key: partial.key,
  };
}

describe('#31 AC3 — typed metal-coordination bond model and kind propagation', () => {
  it('exports kind helpers where undefined and covalent mean covalent, only coordination is typed', () => {
    expect(isCovalentBond({})).toBe(true);
    expect(isCovalentBond({ kind: 'covalent' })).toBe(true);
    expect(isCovalentBond({ kind: 'metal-coordination' })).toBe(false);
    expect(isMetalCoordinationBond({ kind: 'metal-coordination' })).toBe(true);
    expect(isMetalCoordinationBond({ kind: 'covalent' })).toBe(false);
    expect(isMetalCoordinationBond({})).toBe(false);
  });

  it('extracts Mol* metal-coordination flags as kind on 4HHB (20 Fe bonds) and 1CA2 (4 Zn bonds)', () => {
    const hhbCoord = coordinationBonds(hhbLoaded.table.bonds);
    expect(hhbCoord).toHaveLength(20);
    expect(coordinationBonds(hhbLoaded.bonds)).toHaveLength(20);
    // All 20 coordination bonds touch a HEM FE atom; FE has no covalent neighbors in 4HHB.
    const feKeys = new Set(hhbLoaded.table.atoms.filter((a) => a.elem === 'FE').map((a) => a.key));
    expect(feKeys.size).toBe(4);
    for (const b of hhbCoord) {
      expect(feKeys.has(b.a) || feKeys.has(b.b)).toBe(true);
    }
    for (const fe of feKeys) {
      const inc = hhbLoaded.table.bonds.filter((b) => b.a === fe || b.b === fe);
      expect(inc).toHaveLength(5);
      expect(inc.every(isMetalCoordinationBond)).toBe(true);
      const partnerResns = inc.map((b) => {
        const other = hhbLoaded.table.byKey.get(b.a === fe ? b.b : b.a)!;
        return `${other.resn}:${other.name}`;
      });
      expect(partnerResns.filter((s) => s === 'HIS:NE2')).toHaveLength(1);
      for (const n of ['NA', 'NB', 'NC', 'ND']) expect(partnerResns).toContain(`HEM:${n}`);
    }
    // Ordinary covalent bonds never carry an explicit kind key (legacy literal compatibility).
    const porphyrinCovalent = hhbLoaded.table.bonds.filter((b) => !hhbCoord.includes(b) && hhbLoaded.table.byKey.get(b.a)?.resn === 'HEM');
    expect(porphyrinCovalent.length).toBeGreaterThan(40);
    for (const b of porphyrinCovalent) {
      expect(isCovalentBond(b)).toBe(true);
      expect('kind' in b).toBe(false);
    }

    const ca2Coord = coordinationBonds(ca2Loaded.table.bonds);
    expect(ca2Coord).toHaveLength(4);
    expect(coordinationBonds(ca2Loaded.bonds)).toHaveLength(4);
    for (const b of ca2Coord) {
      expect(b.a === CA2_ZN_KEY || b.b === CA2_ZN_KEY).toBe(true);
      const other = b.a === CA2_ZN_KEY ? b.b : b.a;
      expect(CA2_ZN_DONOR_KEYS.has(other)).toBe(true);
      const donor = ca2Loaded.table.byKey.get(other)!;
      const covalentNeighbors = ca2Loaded.table.bonds.filter(
        (x) => isCovalentBond(x) && (x.a === other || x.b === other),
      );
      if (donor.resn === 'HIS') expect(covalentNeighbors.length).toBeGreaterThan(0);
      expect(donor.elem).not.toBe('ZN');
    }
  });

  it('finalizeAtoms keeps first-wins order/aromatic and merges kind without losing coordination', () => {
    const raw: RawAtom[] = [
      { chain: 'A', resSeq: 1, insCode: '', resn: 'LIG', name: 'N1', altloc: '', elem: 'N', x: 0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { chain: 'A', resSeq: 1, insCode: '', resn: 'LIG', name: 'M1', altloc: '', elem: 'ZN', x: 2, y: 0, z: 0, isPolymer: false, isSolvent: false },
    ];
    const table = finalizeAtoms('syn', raw, [
      { a: 0, b: 1, order: 2, aromatic: true },
      { a: 1, b: 0, order: 1, kind: 'metal-coordination' },
      { a: 0, b: 1, kind: 'covalent' },
    ]);
    expect(table.bonds).toHaveLength(1);
    expect(table.bonds[0]).toMatchObject({
      a: 'A:1:LIG:M1',
      b: 'A:1:LIG:N1',
      order: 2,
      aromatic: true,
      kind: 'metal-coordination',
    });

    const firstCoord = finalizeAtoms('syn', raw, [
      { a: 0, b: 1, kind: 'metal-coordination' },
      { a: 0, b: 1, order: 1 },
    ]);
    expect(firstCoord.bonds[0]?.kind).toBe('metal-coordination');
    const plain = finalizeAtoms('syn', raw, [{ a: 0, b: 1, order: 1 }]);
    expect(plain.bonds[0]).toEqual({ a: 'A:1:LIG:M1', b: 'A:1:LIG:N1', order: 1 });
    expect('kind' in plain.bonds[0]!).toBe(false);
  });

  it('mergePreservedBonds preserves and restores metal-coordination kind over untyped parsed bonds', () => {
    const atoms = [
      makeAtom({ key: 'A:1:HIS:NE2', name: 'NE2', resn: 'HIS', elem: 'N', x: 0, y: 0, z: 0 }),
      makeAtom({ key: 'A:2:ZN:ZN', name: 'ZN', resn: 'ZN', elem: 'ZN', x: 2, y: 0, z: 0 }),
    ];
    const valid = new Map(atoms.map((a) => [a.key, a]));
    const source: AtomBond[] = [
      { a: 'A:1:HIS:NE2', b: 'A:2:ZN:ZN', kind: 'metal-coordination', order: 1 },
    ];
    const parsedUntyped: AtomBond[] = [{ a: 'A:1:HIS:NE2', b: 'A:2:ZN:ZN', order: 1 }];
    const merged = mergePreservedBonds(parsedUntyped, source, valid);
    expect(merged).toEqual([
      { a: 'A:1:HIS:NE2', b: 'A:2:ZN:ZN', order: 1, kind: 'metal-coordination' },
    ]);
    const mergedReverse = mergePreservedBonds(source, parsedUntyped, valid);
    expect(mergedReverse[0]?.kind).toBe('metal-coordination');
  });

  it('serializeAtomsToMmcif writes metalc from kind (even on organic pairs) and round-trips kind via Mol*', async () => {
    // 1CA2 real Zn bonds round-trip through mmCIF metalc without relying on in-memory merge.
    const rt = await loadHeadlessStructure('1ca2-mmcif-rt', 'mmcif', ca2CifText);
    expect(coordinationBonds(rt.table.bonds)).toHaveLength(4);
    const rtZnEdges = new Set(
      coordinationBonds(rt.table.bonds).map((b) => (b.a < b.b ? `${b.a}|${b.b}` : `${b.b}|${b.a}`)),
    );
    const origPairs = new Set(
      coordinationBonds(ca2Loaded.table.bonds).map((b) => (b.a < b.b ? `${b.a}|${b.b}` : `${b.b}|${b.a}`)),
    );
    expect(rtZnEdges).toEqual(origPairs);

    // Explicit coordination kind on an organic intra-residue single bond forces metalc row and survives re-parse.
    const caKey = 'A:94:HIS:CA';
    const cbKey = 'A:94:HIS:CB';
    const customCif = serializeAtomsToMmcif(ca2Loaded.table.atoms, [
      { a: caKey, b: cbKey, order: 1, kind: 'metal-coordination' },
    ]);
    expect(customCif).toMatch(/^\d+ metalc \S+ \S+ \d+ HIS CA .* \S+ \S+ \d+ HIS CB /m);
    const customRt = await loadHeadlessStructure('custom-mmcif-rt', 'mmcif', customCif);
    const caCb = customRt.table.bonds.find(
      (b) => (b.a === caKey && b.b === cbKey) || (b.a === cbKey && b.b === caKey),
    );
    expect(caCb).toMatchObject({ kind: 'metal-coordination', order: 1 });
  });

  it('structureSignature fingerprints bond kind distinctly', () => {
    const atoms = ca2Loaded.table.atoms;
    const base = ca2Loaded.table.bonds;
    const flipped = base.map((b) =>
      isMetalCoordinationBond(b) ? { ...b, kind: 'covalent' as const } : b,
    );
    expect(structureSignature({ atoms, bonds: base })).not.toBe(structureSignature({ atoms, bonds: flipped }));
    const copyBase = base.map((b) => ({ ...b }));
    expect(structureSignature({ atoms, bonds: base })).toBe(structureSignature({ atoms, bonds: copyBase }));
  });
});

describe('#31 AC4 — selection dual graphs and bymolecule coordination isolation', () => {
  it('4HHB createSelectionEvalContext exposes full bondNeighbors and covalent-only covalentNeighbors', () => {
    const obj = domainObjectFromTable('4hhb', 'pdb', hhbText, hhbLoaded.table);
    const ctx = createSelectionEvalContext(stateWith([obj]));
    const src = ctx.objects[0]!;
    expect(src.bondNeighbors).toBeDefined();
    expect(src.covalentNeighbors).toBeDefined();

    const feKeys = obj.atoms.filter((a) => a.elem === 'FE').map((a) => a.key);
    for (const fe of feKeys) {
      expect(src.bondNeighbors!.get(fe)?.size).toBe(5);
      expect(src.covalentNeighbors!.get(fe)?.size ?? 0).toBe(0);
    }

    for (const expr of ['neighbor (resn HEM and elem FE)', 'bound_to (resn HEM and elem FE)']) {
      expect(selectionSize(evaluateSelectionText(expr, ctx))).toBe(20);
    }

    // AC4: bymolecule from the 4 FE seeds reaches only the 4 FE atoms (all Fe neighbors are coordination).
    const bmFe = evaluateSelectionText('bymolecule (resn HEM and elem FE)', ctx);
    expect(keysOf(bmFe, obj.id)).toEqual(new Set(feKeys));

    // Seed a whole HEM residue: bymolecule stays inside the covalent HEM component and never reaches HIS.
    const chainAHeM = obj.atoms.filter((a) => a.resn === 'HEM' && a.chain === 'A');
    const hemeSeedKeys = new Set(chainAHeM.map((a) => a.key));
    expect(hemeSeedKeys.size).toBeGreaterThan(40);
    const bmHeme = keysOf(evaluateSelectionText('bymolecule (resn HEM and chain A)', ctx), obj.id);
    const expectedCovalent = referenceBfs(
      obj.bonds.filter(isCovalentBond),
      hemeSeedKeys,
    );
    expect(bmHeme).toEqual(expectedCovalent);
    const coordinatingHis = obj.atoms.filter((a) => {
      if (a.resn !== 'HIS' || a.name !== 'NE2' || a.chain !== 'A') return false;
      return obj.bonds.some(
        (b) =>
          isMetalCoordinationBond(b) &&
          ((b.a === a.key && hemeSeedKeys.has(b.b)) || (b.b === a.key && hemeSeedKeys.has(b.a))),
      );
    });
    expect(coordinatingHis.length).toBe(1);
    for (const his of coordinatingHis) {
      expect(bmHeme.has(his.key)).toBe(false);
    }
    // And neighbor still crosses to that coordinating His NE2.
    const nbFromHemeFe = keysOf(evaluateSelectionText('neighbor (resn HEM and chain A and name FE)', ctx), obj.id);
    expect(nbFromHemeFe.has(coordinatingHis[0]!.key)).toBe(true);
  });

  it('1CA2 neighbor/bound_to cross Zn coordination (4 donors) while bymolecule never crosses to Zn or water', () => {
    const obj = domainObjectFromTable('1ca2', 'pdb', ca2PdbText, ca2Loaded.table);
    const ctx = createSelectionEvalContext(stateWith([obj]));

    for (const expr of ['neighbor (elem ZN)', 'bound_to (elem ZN)']) {
      expect(keysOf(evaluateSelectionText(expr, ctx), obj.id)).toEqual(CA2_ZN_DONOR_KEYS);
    }

    const his94Ne2 = 'A:94:HIS:NE2';
    const bmHis = keysOf(evaluateSelectionText(`bymolecule (chain A and resi 94 and name NE2)`, ctx), obj.id);
    expect(bmHis.size).toBe(2039);
    expect(bmHis).toEqual(referenceBfs(obj.bonds.filter(isCovalentBond), [his94Ne2]));
    expect(bmHis.has(CA2_ZN_KEY)).toBe(false);
    expect(bmHis.has('A:263:HOH:O')).toBe(false);
    expect(bmHis.has('A:94:HIS:CA')).toBe(true);
    expect(bmHis.has('A:94:HIS:CD2')).toBe(true);

    // Seeding on Zn itself in bymolecule stays on the isolated covalent metal atom.
    const bmZn = keysOf(evaluateSelectionText('bymolecule (elem ZN)', ctx), obj.id);
    expect(bmZn).toEqual(new Set([CA2_ZN_KEY]));
  });

  it('byMolecule uses covalentNeighbors ?? bondNeighbors for hand-built SelectionSourceObjects', () => {
    const a1 = makeAtom({ key: 'A:1:ALA:C1', name: 'C1', x: 0, y: 0, z: 0 });
    const a2 = makeAtom({ key: 'A:1:ALA:C2', name: 'C2', x: 1.5, y: 0, z: 0 });
    const a3 = makeAtom({ key: 'A:2:ZN:ZN', name: 'ZN', elem: 'ZN', resn: 'ZN', x: 3, y: 0, z: 0, isPolymer: false });
    const objBase: SelectionSourceObject = {
      id: 'syn',
      atoms: [a1, a2, a3],
      bondNeighbors: new Map([
        [a1.key, new Set([a2.key])],
        [a2.key, new Set([a1.key, a3.key])],
        [a3.key, new Set([a2.key])],
      ]),
    };
    const evalIn = (obj: SelectionSourceObject) =>
      keysOf(
        evaluateSelectionText('bymolecule name C1', {
          objects: [obj],
          currentSelection: new Map(),
          resolveNamed: () => undefined,
        }),
        'syn',
      );
    // Without covalentNeighbors, legacy fallback uses bondNeighbors (crosses all given edges).
    expect(evalIn(objBase)).toEqual(new Set([a1.key, a2.key, a3.key]));
    // With covalentNeighbors supplied, bymolecule uses it preferentially.
    expect(
      evalIn({
        ...objBase,
        covalentNeighbors: new Map([[a1.key, new Set([a2.key])], [a2.key, new Set([a1.key])]]),
      }),
    ).toEqual(new Set([a1.key, a2.key]));
  });

  it('preserves exact missing-bond-graph error and leaves both neighbor maps undefined', () => {
    const a1 = makeAtom({ key: 'A:1:ALA:CA', name: 'CA', x: 0, y: 0, z: 0 });
    const obj = {
      id: 'nobonds',
      name: 'nobonds',
      format: 'pdb',
      sourceText: '',
      revision: 1,
      atoms: [a1],
      byKey: new Map([[a1.key, a1]]),
      bonds: undefined as unknown as ReadonlyArray<AtomBond>,
      chains: ['A'],
      residueCount: 1,
      hasLigand: false,
      hasPlddt: false,
      ligandInstances: [],
    } as DomainObject;
    const ctx = createSelectionEvalContext(stateWith([obj]));
    expect(ctx.objects[0]!.bondNeighbors).toBeUndefined();
    expect(ctx.objects[0]!.covalentNeighbors).toBeUndefined();
    for (const expr of ['neighbor name CA', 'bound_to name CA']) {
      expect(() => evaluateSelectionText(expr, ctx)).toThrowError(
        "Bond connectivity is unavailable for object 'nobonds' (neighbor/bound_to require a bond graph).",
      );
      try {
        evaluateSelectionText(expr, ctx);
        expect.unreachable('expected SelectionError');
      } catch (err) {
        expect(err).toBeInstanceOf(SelectionError);
      }
    }
  });

  it('selection.test.ts has zero known-divergence exclusion list', () => {
    const src = readFileSync(resolve(ROOT, 'src/tests/unit/selection.test.ts'), 'utf8');
    expect(src).not.toContain('KNOWN_DIVERGENCES');
  });
});

describe('#31 AC3 — end-to-end kind preservation through remove / create / extract / h_add', () => {
  it('h_add default (append) and override (rebuild) paths keep all 4 Zn coordination kinds on 1CA2', async () => {
    const s1 = new StudioSession();
    await s1.openPdbText(ca2CifText, '1ca2.cif');
    const r1 = await s1.executeCommand('h_add');
    expect(r1.status).toBe('ok');
    const obj1 = domainOf(s1).objects.find((o) => o.name === '1ca2')!;
    expect(coordinationBonds(obj1.bonds)).toHaveLength(4);
    const coordNeighbors = new Set(
      coordinationBonds(obj1.bonds).map((b) => (b.a === CA2_ZN_KEY ? b.b : b.a)),
    );
    expect(coordNeighbors).toEqual(CA2_ZN_DONOR_KEYS);
    // Covalent bonds are not accidentally tagged coordination, and H placement stayed chemically sane.
    const ne2 = obj1.byKey.get('A:94:HIS:NE2')!;
    const attachedH = obj1.atoms.filter(
      (a) => a.isHydrogen && Math.hypot(a.x - ne2.x, a.y - ne2.y, a.z - ne2.z) < 1.3,
    );
    expect(attachedH).toHaveLength(0); // NE2 coordinates Zn -> unprotonated in HID
    expect(obj1.bonds.filter((b) => b.kind !== undefined && b.kind !== 'metal-coordination')).toHaveLength(0);

    const s2 = new StudioSession();
    await s2.openPdbText(ca2CifText, '1ca2.cif');
    const r2 = await s2.executeCommand('h_add chain A and resi 94, protonation=chain A and resi 94:HIP');
    expect(r2.status).toBe('ok');
    const obj2 = domainOf(s2).objects.find((o) => o.name === '1ca2')!;
    expect(coordinationBonds(obj2.bonds)).toHaveLength(4);
  });

  it('create and extract keep coordination kind and dual selection graphs on the new object', async () => {
    const session = new StudioSession();
    await session.openPdbText(ca2CifText, '1ca2.cif');
    const cr = await session.executeCommand(
      'create znp, (elem ZN) or (chain A and resi 94 and name NE2) or (chain A and resi 96 and name NE2) or (chain A and resi 119 and name ND1) or (chain A and resi 263 and name O)',
    );
    expect(cr.status).toBe('ok');
    const znp = domainOf(session).objects.find((o) => o.name === 'znp')!;
    expect(znp.atoms).toHaveLength(5);
    expect(coordinationBonds(znp.bonds)).toHaveLength(4);

    const ctx = createSelectionEvalContext({ ...domainOf(session), objects: [znp] });
    const zn = znp.atoms.find((a) => a.elem === 'ZN')!;
    expect(ctx.objects[0]!.bondNeighbors!.get(zn.key)?.size).toBe(4);
    expect(ctx.objects[0]!.covalentNeighbors!.get(zn.key)?.size ?? 0).toBe(0);

    const s2 = new StudioSession();
    await s2.openPdbText(ca2CifText, '1ca2.cif');
    const ex = await s2.executeCommand('extract znp, (elem ZN) or (chain A and resi 94 and name NE2)');
    expect(ex.status).toBe('ok');
    const ext = domainOf(s2).objects.find((o) => o.name === 'znp')!;
    expect(coordinationBonds(ext.bonds)).toHaveLength(1);
    expect(isCovalentBond(ext.bonds.find(isMetalCoordinationBond)!)).toBe(false);
  });

  it('remove preserves kind on surviving coordination bonds via mmCIF round-trip and PDB in-memory merge', async () => {
    // mmCIF path: Mol* re-parse from serialized metalc itself recovers kind.
    const s1 = new StudioSession();
    await s1.openPdbText(ca2CifText, '1ca2.cif');
    expect((await s1.executeCommand('remove chain A and resi 10')).status).toBe('ok');
    const obj1 = domainOf(s1).objects.find((o) => o.name === '1ca2')!;
    expect(obj1.byKey.has('A:10:HIS:CA')).toBe(false);
    expect(coordinationBonds(obj1.bonds)).toHaveLength(4);

    // PDB path (viewer-loaded topology on PDB source): parsed PDB CONECT re-parse is untyped,
    // so in-memory mergePreservedBonds is what keeps kind.
    const s2 = new StudioSession();
    await s2.openPdbText(ca2PdbText, '1ca2.pdb');
    const target = domainOf(s2).objects[0]!;
    const idx = domainOf(s2).objects.indexOf(target);
    const pdbDomain = domainObjectFromTable(target.id, 'pdb', ca2PdbText, ca2Loaded.table);
    domainOf(s2).objects[idx] = pdbDomain;
    expect((await s2.executeCommand('remove chain A and resi 10')).status).toBe('ok');
    const obj2 = domainOf(s2).objects[idx]!;
    expect(obj2.byKey.has('A:10:HIS:CA')).toBe(false);
    expect(coordinationBonds(obj2.bonds)).toHaveLength(4);
  });
});

describe('#31 AC4 — covalent-only consumers never treat coordination as covalent bonding', () => {
  it('computeHydrogens excludes non-metal typed coordination neighbors from heavy/orders/directions', () => {
    // Two heavy carbon atoms (non-metal elems so metal-element heuristic alone would not filter them):
    // covalently bonded to nothing else on target C; adding a typed coordination bond to another C
    // must not change target's hydrogen placement at all.
    const target = makeAtom({ key: 'L:1:LIG:C1', name: 'C1', resn: 'LIG', chain: 'L', elem: 'C', x: 0, y: 0, z: 0, isPolymer: false });
    const neighborC = makeAtom({ key: 'L:1:LIG:C2', name: 'C2', resn: 'LIG', chain: 'L', elem: 'C', x: 1.45, y: 0, z: 0, isPolymer: false });
    const coordPartner = makeAtom({ key: 'L:2:LIG:C9', name: 'C9', resn: 'LIG', chain: 'L', elem: 'C', x: 0, y: 1.4, z: 0, isPolymer: false });
    const baseBonds: AtomBond[] = [{ a: target.key, b: neighborC.key, order: 1 }];
    const coordBond: AtomBond = { a: target.key, b: coordPartner.key, kind: 'metal-coordination' };

    const basePl = computeHydrogens([target, neighborC, coordPartner], baseBonds).filter((p) => p.parentKey === target.key);
    const withCoord = computeHydrogens([target, neighborC, coordPartner], [...baseBonds, coordBond]).filter((p) => p.parentKey === target.key);
    expect(basePl).toHaveLength(3); // non-polymer C with 1 covalent single neighbor -> CH3
    expect(withCoord).toEqual(basePl);

    // The exact same pair WITHOUT typed kind is covalent -> changes valence to CH2.
    const withCovalent = computeHydrogens(
      [target, neighborC, coordPartner],
      [...baseBonds, { a: target.key, b: coordPartner.key, order: 1 }],
    ).filter((p) => p.parentKey === target.key);
    expect(withCovalent).toHaveLength(2);
  });

  it('perceiveCoordination honors typed metal-coordination edges beyond the geometric distance window', () => {
    const donor = makeAtom({ key: 'A:94:HIS:NE2', name: 'NE2', resn: 'HIS', elem: 'N', x: 0, y: 0, z: 0 });
    const zn = makeAtom({ key: 'A:262:ZN:ZN', name: 'ZN', resn: 'ZN', elem: 'ZN', x: 3.4, y: 0, z: 0, isPolymer: false });
    const sites = perceiveCoordination([donor, zn], [{ a: donor.key, b: zn.key, kind: 'metal-coordination' }]);
    expect(sites).toHaveLength(1);
    expect(sites[0]).toMatchObject({ donorKey: donor.key, metalKey: zn.key, source: 'typed-bond' });
  });

  it('clashes reports Zn-bridged His donors that are only linked by metal coordination (not 1-3 covalent)', async () => {
    const n1 = makeAtom({ key: 'A:1:HIS:NE2', name: 'NE2', resn: 'HIS', resi: '1', elem: 'N', x: 0, y: 0, z: 0 });
    const n2 = makeAtom({ key: 'A:2:HIS:NE2', name: 'NE2', resn: 'HIS', resi: '2', elem: 'N', x: 2.0, y: 0, z: 0 });
    // Zn sits at 2.6 A from each donor N (> 2.2 A clash cutoff), so Zn–N contacts do not appear as clashes.
    const zn = makeAtom({ key: 'A:3:ZN:ZN', name: 'ZN', resn: 'ZN', resi: '3', chain: 'B', elem: 'ZN', x: 1.0, y: 2.4, z: 0, isPolymer: false, isSolvent: false });
    // True covalent 1-3 control chain placed 20 A away (C1..C3 = ~1.92 A, 1-3 bonded).
    const c1 = makeAtom({ key: 'C:10:ALA:CA', name: 'CA', resn: 'ALA', chain: 'C', resi: '10', elem: 'C', x: 20, y: 0, z: 0 });
    const c2 = makeAtom({ key: 'C:11:ALA:CA', name: 'CA', resn: 'ALA', chain: 'C', resi: '11', elem: 'C', x: 21.5, y: 0, z: 0 });
    const c3 = makeAtom({ key: 'C:12:ALA:CA', name: 'CA', resn: 'ALA', chain: 'C', resi: '12', elem: 'C', x: 21.5, y: 1.2, z: 0 });
    const atoms = [n1, n2, zn, c1, c2, c3];
    const table = {
      atoms,
      byKey: new Map(atoms.map((a) => [a.key, a])),
      chains: ['A', 'B', 'C'],
      residueCount: 6,
      bonds: [] as AtomBond[],
    };
    const bonds: AtomBond[] = [
      { a: n1.key, b: zn.key, kind: 'metal-coordination' },
      { a: n2.key, b: zn.key, kind: 'metal-coordination' },
      { a: c1.key, b: c2.key },
      { a: c2.key, b: c3.key },
    ];
    const obj = domainObjectFromTable('bridge', 'pdb', '', table, bonds);
    const session = new StudioSession();
    domainOf(session).objects.push(obj);

    const outcome = await session.executeCommand('clashes all, 2.2');
    expect(outcome.status).toBe('ok');
    const res = domainOf(session).results.at(-1)!;
    const pairLabels = res.rows.map((r) => [String(r.values.atomA), String(r.values.atomB)].sort().join(' <> '));
    const hisPair = ['A:HIS1:NE2', 'A:HIS2:NE2'].sort().join(' <> ');
    expect(pairLabels).toContain(hisPair);
    // True covalent 1-3 carbon pair is still excluded by clashes.
    const cPair = ['C:ALA10:CA', 'C:ALA12:CA'].sort().join(' <> ');
    expect(pairLabels).not.toContain(cPair);
    expect(pairLabels).not.toContain(['C:ALA10:CA', 'C:ALA11:CA'].sort().join(' <> '));

    // Control: if the two Zn bonds are covalent, the two His N atoms become 1-3 and get excluded.
    const covObj: DomainObject = {
      ...obj,
      bonds: bonds.map((b) => ({ a: b.a, b: b.b })),
    };
    domainOf(session).objects[0] = covObj;
    domainOf(session).results.length = 0;
    expect((await session.executeCommand('clashes all, 2.2')).status).toBe('ok');
    const res2 = domainOf(session).results.at(-1)!;
    const labels2 = res2.rows.map((r) => [String(r.values.atomA), String(r.values.atomB)].sort().join(' <> '));
    expect(labels2).not.toContain(hisPair);
  });

  it('analysis buildAdjacency excludes metal coordination edges from donor angle environment', () => {
    const n1 = makeAtom({ key: 'A:1:HIS:NE2', name: 'NE2', resn: 'HIS', elem: 'N', x: 0, y: 0, z: 0 });
    const cd2 = makeAtom({ key: 'A:1:HIS:CD2', name: 'CD2', resn: 'HIS', elem: 'C', x: 1.3, y: 0, z: 0 });
    const zn = makeAtom({ key: 'A:262:ZN:ZN', name: 'ZN', resn: 'ZN', elem: 'ZN', x: 2.1, y: 0, z: 0, isPolymer: false });
    const atoms = [n1, cd2, zn];
    const bonds: AtomBond[] = [
      { a: n1.key, b: cd2.key, order: 1 },
      { a: n1.key, b: zn.key, kind: 'metal-coordination' },
    ];
    const table = { atoms, byKey: new Map(atoms.map((a) => [a.key, a])), chains: ['A'], residueCount: 2, bonds };
    const obj = domainObjectFromTable('hbond-env', 'pdb', '', table, bonds);
    const adj = buildAdjacency(obj);
    expect(adj.get(n1.key)).toEqual([cd2.key]);
    expect(adj.get(zn.key)).toBeUndefined();
  });
});
