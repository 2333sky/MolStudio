import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  addInterObjectCovalentLink,
  cloneDomain,
  createDomainObject,
  emptyDomain,
  isCovalentBond,
  pruneInvalidInterObjectLinks,
  removeObject,
  type DomainObject,
  type DomainState,
  type InterObjectCovalentLink,
} from '@/domain/state';
import {
  finalizeAtoms,
  type AtomBond,
  type AtomRecord,
  type AtomSelection,
  type RawAtom,
} from '@/domain/atoms';
import { clashesHandler } from '@/commands/handlers/pymolOps';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import { StudioSession } from '@/stores/session';
import { serializeProject } from '@/persistence/project';

const FIXTURE_PATH = path.resolve(process.cwd(), 'tests/fixtures/covalent/covpl.cif');
const readFixture = (): string => fs.readFileSync(FIXTURE_PATH, 'utf8');
/** Always read current committed domain (session transactions swap `domain`). */
const getDomain = (session: StudioSession): DomainState =>
  (session as unknown as { domain: DomainState }).domain;

interface Spec {
  label: string;
  chain?: string;
  resi?: string;
  resn?: string;
  name: string;
  elem?: string;
  x: number;
  y?: number;
  z?: number;
  altloc?: string;
}

function makeTestObject(
  id: string,
  specs: Spec[],
  bonds: AtomBond[],
): { obj: DomainObject; key: (label: string) => string } {
  const raw: RawAtom[] = specs.map((s, i) => ({
    id: i + 1,
    chain: s.chain ?? 'A',
    resSeq: Number.parseInt(s.resi ?? '1', 10),
    insCode: '',
    resn: s.resn ?? 'ALA',
    name: s.name,
    altloc: s.altloc ?? '',
    elem: s.elem ?? 'C',
    x: s.x,
    y: s.y ?? 0,
    z: s.z ?? 0,
    isPolymer: (s.resn ?? 'ALA') !== 'LIG',
    isSolvent: false,
  }));
  // Ignore finalizeAtoms' geometry-inferred bonds for topology: tests supply exact bonds.
  const table = finalizeAtoms(id, raw, []);
  const { object } = createDomainObject({
    id,
    name: id,
    format: 'pdb',
    sourceText: '',
    info: {
      table,
      bonds,
      warnings: [],
      hasLigand: false,
      hasPlddt: false,
    },
  });
  const labels = new Map<string, string>();
  specs.forEach((s, i) => labels.set(s.label, table.atoms[i]!.key));
  return { obj: object, key: (label: string) => labels.get(label)! };
}

function addObjToState(state: DomainState, obj: DomainObject): void {
  state.objects.push(obj);
  state.objectVisible.set(obj.id, true);
}

function makeClashCtx(state: DomainState) {
  return {
    state,
    markChanged: () => {},
    setActiveResult: (_id: string | null) => {},
    parseStructure: async () => {
      throw new Error('not used in pure clashes unit test');
    },
    notify: () => {},
  } as unknown as Parameters<typeof clashesHandler>[0];
}

type Pair = [string, string]; // `${objectId}|${atomKey}` pairs

function runClashes(state: DomainState, expr = 'all', cutoff?: number) {
  const args = cutoff !== undefined ? [expr, String(cutoff)] : [expr];
  const res = clashesHandler(makeClashCtx(state), args, '');
  if (!res || res instanceof Promise || res.status !== 'ok') {
    throw new Error('clashesHandler failed or returned unexpected result');
  }
  const result = state.results[state.results.length - 1]!;
  return { res, result, pairs: pairsFromResult(result.rows) };
}

function pairsFromResult(rows: Array<{ members: AtomSelection }>): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const ends: string[] = [];
    for (const [objId, keys] of row.members) {
      for (const k of keys) ends.push(`${objId}|${k}`);
    }
    ends.sort();
    out.add(ends.join(' <> '));
  }
  return out;
}

function pairKey(aObj: string, aKey: string, bObj: string, bKey: string): string {
  const ends = [`${aObj}|${aKey}`, `${bObj}|${bKey}`].sort();
  return `${ends[0]} <> ${ends[1]}`;
}

function hasBond(bonds: ReadonlyArray<AtomBond>, k1: string, k2: string): boolean {
  return bonds.some(
    (b) => (b.a === k1 && b.b === k2) || (b.a === k2 && b.b === k1),
  );
}

/**
 * Standard pure unit topology (heavy atoms only):
 *   prot: SG(0,0,0,S) -- CB(1.0,1.5,0,C); P_other(20,0,0,C)
 *   lig:  C1(1.8,0,0) -- C2(1.7,1.1,0); L_other(21.4,0,0)
 *   cross link: SG - C1
 *   SG-C1 = 1.80 A (1-2), SG-C2 = 2.02 A (1-3 link+L bond),
 *   CB-C1 = 1.70 A (1-3 P bond+link), CB-C2 = 0.81 A (1-4: 3 hops),
 *   P_other-L_other = 1.40 A (nonbonded).
 */
function buildLinkedPairState() {
  const state = emptyDomain();
  const { obj: prot, key: pk } = makeTestObject(
    'prot',
    [
      { label: 'sg', chain: 'A', resi: '1', resn: 'CYS', name: 'SG', elem: 'S', x: 0, y: 0 },
      { label: 'cb', chain: 'A', resi: '1', resn: 'CYS', name: 'CB', elem: 'C', x: 1.0, y: 1.5 },
      { label: 'po', chain: 'A', resi: '9', resn: 'ALA', name: 'CA', elem: 'C', x: 20, y: 0 },
    ],
    [],
  );
  prot.bonds = [{ a: pk('cb'), b: pk('sg'), order: 1 }];
  const { obj: lig, key: lk } = makeTestObject(
    'lig',
    [
      { label: 'c1', chain: 'L', resi: '5', resn: 'LIG', name: 'C1', elem: 'C', x: 1.8, y: 0 },
      { label: 'c2', chain: 'L', resi: '5', resn: 'LIG', name: 'C2', elem: 'C', x: 1.7, y: 1.1 },
      { label: 'lo', chain: 'L', resi: '5', resn: 'LIG', name: 'C9', elem: 'C', x: 21.4, y: 0 },
    ],
    [],
  );
  lig.bonds = [{ a: lk('c1'), b: lk('c2'), order: 1 }];
  addObjToState(state, prot);
  addObjToState(state, lig);
  return {
    state,
    prot,
    lig,
    k: { sg: pk('sg'), cb: pk('cb'), po: pk('po'), c1: lk('c1'), c2: lk('c2'), lo: lk('lo') },
  };
}

describe('Inter-object covalent link model & lifecycle', () => {
  it('canonicalizes endpoints, deduplicates idempotently and validates object/atom existence', () => {
    const { state, k } = buildLinkedPairState();
    expect(addInterObjectCovalentLink(state, {
      a: { objectId: 'lig', atomKey: k.c1 },
      b: { objectId: 'prot', atomKey: k.sg },
      source: 'explicit',
      order: 1,
    })).toBe(true);
    expect(state.interObjectBonds).toHaveLength(1);
    // Canonical endpoint order: 'lig' sorts before 'prot'.
    expect(state.interObjectBonds![0]).toMatchObject({
      a: { objectId: 'lig', atomKey: k.c1 },
      b: { objectId: 'prot', atomKey: k.sg },
      source: 'explicit',
      order: 1,
    });
    // Reverse orientation of same pair is a no-op.
    expect(addInterObjectCovalentLink(state, {
      a: { objectId: 'prot', atomKey: k.sg },
      b: { objectId: 'lig', atomKey: k.c1 },
      source: 'metadata',
    })).toBe(false);
    expect(state.interObjectBonds).toHaveLength(1);

    // Same-object, missing atom and missing object are rejected.
    expect(addInterObjectCovalentLink(state, {
      a: { objectId: 'prot', atomKey: k.sg },
      b: { objectId: 'prot', atomKey: k.cb },
      source: 'explicit',
    })).toBe(false);
    expect(addInterObjectCovalentLink(state, {
      a: { objectId: 'prot', atomKey: 'does-not-exist' },
      b: { objectId: 'lig', atomKey: k.c1 },
      source: 'explicit',
    })).toBe(false);
    expect(addInterObjectCovalentLink(state, {
      a: { objectId: 'ghost', atomKey: k.sg },
      b: { objectId: 'lig', atomKey: k.c1 },
      source: 'explicit',
    })).toBe(false);
    expect(state.interObjectBonds).toHaveLength(1);
  });

  it('prunes invalid/duplicate links, deep-copies in cloneDomain and cleans up in removeObject', () => {
    const { state, k } = buildLinkedPairState();
    addInterObjectCovalentLink(state, {
      a: { objectId: 'prot', atomKey: k.sg },
      b: { objectId: 'lig', atomKey: k.c1 },
      source: 'metadata',
    });
    state.interObjectBonds!.push(
      {
        a: { objectId: 'prot', atomKey: 'missing-atom' },
        b: { objectId: 'lig', atomKey: k.c1 },
        source: 'explicit',
      },
      {
        a: { objectId: 'prot', atomKey: k.cb },
        b: { objectId: 'prot', atomKey: k.sg },
        source: 'explicit',
      },
    );
    expect(pruneInvalidInterObjectLinks(state.interObjectBonds, state.objects)).toHaveLength(1);

    const cloned = cloneDomain(state);
    // cloneDomain deep-copies verbatim (pruning is a separate explicit step).
    expect(cloned.interObjectBonds).toHaveLength(3);
    expect(cloned.interObjectBonds).not.toBe(state.interObjectBonds);
    expect(cloned.interObjectBonds![0]).not.toBe(state.interObjectBonds![0]);
    expect(cloned.interObjectBonds![0]!.a).not.toBe(state.interObjectBonds![0]!.a);
    expect(cloned.interObjectBonds![0]!.b).not.toBe(state.interObjectBonds![0]!.b);
    const origAKey = state.interObjectBonds![0]!.a.atomKey;
    cloned.interObjectBonds![0]!.a.atomKey = 'mutated-in-clone';
    expect(state.interObjectBonds![0]!.a.atomKey).toBe(origAKey);

    state.interObjectBonds = pruneInvalidInterObjectLinks(state.interObjectBonds, state.objects);
    removeObject(state, 'lig');
    expect(state.interObjectBonds).toEqual([]);
    expect(runClashes(state).pairs.size).toBe(0);
  });

  it('isCovalentBond treats only non-metal-coordination edges as covalent', () => {
    expect(isCovalentBond({ a: 'x', b: 'y' })).toBe(true);
    expect(isCovalentBond({ a: 'x', b: 'y', kind: 'metal-coordination' } as AtomBond)).toBe(false);
  });
});

describe('clashes inter-object 1-2/1-3 exclusion (AC2, AC3, AC4)', () => {
  it('AC2: excludes cross-object 1-2 and mixed 1-3 paths, keeps 3-hop 1-4 and AC3 nonbonded pairs', () => {
    const { state, k } = buildLinkedPairState();

    // Baseline before explicit link: all 5 cross-object close pairs reported
    // (intra-object SG-CB and C1-C2 excluded as before).
    const before = runClashes(state);
    expect(before.pairs.size).toBe(5);
    expect(before.pairs.has(pairKey('prot', k.sg, 'lig', k.c1))).toBe(true);

    addInterObjectCovalentLink(state, {
      a: { objectId: 'prot', atomKey: k.sg },
      b: { objectId: 'lig', atomKey: k.c1 },
      source: 'explicit',
    });
    const after = runClashes(state);
    // 1-2 linked pair excluded.
    expect(after.pairs.has(pairKey('prot', k.sg, 'lig', k.c1))).toBe(false);
    // 1-3 (link + ligand bond) excluded.
    expect(after.pairs.has(pairKey('prot', k.sg, 'lig', k.c2))).toBe(false);
    // Mixed 1-3 (protein bond + link) excluded.
    expect(after.pairs.has(pairKey('prot', k.cb, 'lig', k.c1))).toBe(false);
    // 1-4 (3 covalent hops: CB-SG-C1-C2) is NOT over-excluded.
    expect(after.pairs.has(pairKey('prot', k.cb, 'lig', k.c2))).toBe(true);
    // AC3: ordinary nonbonded contact on different atoms still reported.
    expect(after.pairs.has(pairKey('prot', k.po, 'lig', k.lo))).toBe(true);
    expect(after.pairs.size).toBe(2);

    // Subtitle is truthful about link count and exclusion scope; no false limitation warning.
    expect(after.result.subtitle).toContain('covalent 1–2/1–3');
    expect(after.result.subtitle).toContain('1 recorded inter-object covalent link');
    expect(after.result.subtitle).not.toContain('excluding 1–2/1–3 bonded pairs');
    expect(after.result.warnings.some((w) => w.includes('proximity alone'))).toBe(false);

    // AC4: when no link is recorded between independent objects, even 1.4 A C-C
    // proximity is NOT turned into a covalent link — all 5 pairs reported.
    const independent = cloneDomain(state);
    independent.interObjectBonds = [];
    const indep = runClashes(independent);
    expect(indep.pairs.size).toBe(5);
    expect(indep.pairs.has(pairKey('prot', k.po, 'lig', k.lo))).toBe(true);
    expect(indep.result.subtitle).toContain('0 recorded inter-object covalent links');
    expect(indep.result.warnings.some((w) => w.includes('proximity alone is never used to infer'))).toBe(true);

    // Selection semantics unchanged: `ea` must be selected; keep filter working.
    const selOnlyProtPo = runClashes(state, `prot and name CA`);
    for (const row of state.results[state.results.length - 1]!.rows) {
      expect([...row.members.keys()]).toContain('prot');
    }
    expect(selOnlyProtPo.pairs.has(pairKey('prot', k.po, 'lig', k.lo))).toBe(true);
    expect(selOnlyProtPo.pairs.size).toBe(1);
  });

  it('keeps intra-object altloc and same-residue same-name exclusions unchanged', () => {
    const state = emptyDomain();
    const { obj } = makeTestObject(
      'one',
      [
        { label: 'a1', chain: 'A', resi: '1', resn: 'ALA', name: 'CA', altloc: 'A', x: 0 },
        { label: 'a2', chain: 'A', resi: '1', resn: 'ALA', name: 'CA', altloc: 'B', x: 0.2 },
        { label: 'b', chain: 'A', resi: '1', resn: 'ALA', name: 'CB', x: 10 },
      ],
      [],
    );
    obj.bonds = [];
    addObjToState(state, obj);
    // Only close pair is the mutually exclusive altloc A/B copy of CA.
    expect(runClashes(state).pairs.size).toBe(0);
    // Moving non-bonded CB close still reports its pairs (not over-excluded).
    obj.atoms = obj.atoms.map((a) => (a.name === 'CB' ? { ...a, x: 0.4 } : a));
    obj.byKey = new Map(obj.atoms.map((a) => [a.key, a]));
    expect(runClashes(state).pairs.size).toBe(2);
  });

  it('never treats metal-coordination edges as covalent 1-2/1-3 links (intra or cross)', () => {
    const state = emptyDomain();
    const { obj: a, key: ka } = makeTestObject(
      'metA',
      [
        { label: 'm1', name: 'ND1', resn: 'HIS', elem: 'N', x: 0 },
        { label: 'zn', name: 'ZN', resn: 'ZN', elem: 'ZN', x: 1.8 },
        { label: 'm2', name: 'NE2', resn: 'HIS', elem: 'N', x: 3.4 },
      ],
      [],
    );
    a.bonds = [
      { a: ka('m1'), b: ka('zn'), kind: 'metal-coordination' } as AtomBond,
      { a: ka('zn'), b: ka('m2'), kind: 'metal-coordination' } as AtomBond,
    ];
    addObjToState(state, a);
    // Both metal edges connect atoms 1.8/1.6 A apart: neither 1-2 metal edge nor
    // metal-bridge 1-3 (m1-zn-m2, 3.4 A outside 2.2 anyway) is covalently excluded.
    const res = runClashes(state);
    expect(res.pairs.has(pairKey('metA', ka('m1'), 'metA', ka('zn')))).toBe(true);
    expect(res.pairs.has(pairKey('metA', ka('zn'), 'metA', ka('m2')))).toBe(true);
    expect(res.pairs.size).toBe(2);

    // Covalent chain m1--c1--m2 (same geometry) DOES exclude m1-m2 via 2 covalent hops.
    const covalentState = emptyDomain();
    const { obj: c, key: kc } = makeTestObject(
      'cov',
      [
        { label: 'm1', name: 'C1', x: 0 },
        { label: 'mid', name: 'C2', x: 1.0 },
        { label: 'm2', name: 'C3', x: 1.8 },
      ],
      [],
    );
    c.bonds = [{ a: kc('m1'), b: kc('mid') }, { a: kc('mid'), b: kc('m2') }];
    addObjToState(covalentState, c);
    expect(runClashes(covalentState).pairs.size).toBe(0);
  });

  it('ignores dangling links in clashes with a warning instead of throwing or mis-excluding', () => {
    const { state, k } = buildLinkedPairState();
    state.interObjectBonds = [{
      a: { objectId: 'prot', atomKey: 'nonexistent-key' },
      b: { objectId: 'lig', atomKey: k.c1 },
      source: 'explicit',
    }];
    const out = runClashes(state);
    expect(out.pairs.size).toBe(5);
    expect(out.result.warnings.some((w) => w.includes('ignored 1 invalid inter-object'))).toBe(true);
  });
});

describe('extract / create / remove link recording and session persistence', () => {
  it('extract skips metal-coordination boundary bonds while recording covalent cut links', async () => {
    const session = new StudioSession();
    const { obj, key } = makeTestObject(
      'm',
      [
        { label: 's1', name: 'C1', resn: 'CYS', x: 0 },
        { label: 'l1', name: 'C9', resn: 'LIG', x: 1.8 },
        { label: 'l2', name: 'C8', resn: 'LIG', x: 10 },
      ],
      [],
    );
    // s1 stays in source; l1 and l2 move into lig_only. s1-l1 is a metal edge
    // crossing the cut (must NOT create a link); l1-l2 is covalent inside ligand.
    obj.bonds = [
      { a: key('s1'), b: key('l1'), kind: 'metal-coordination' } as AtomBond,
      { a: key('l1'), b: key('l2'), order: 1 },
    ];
    addObjToState(getDomain(session), obj);

    const ext = await session.executeCommand('extract lig_only, resn LIG');
    expect(ext.status).toBe('ok');
    expect(getDomain(session).interObjectBonds ?? []).toEqual([]);
    // After extract the 1.8 A metal-linked pair s1-l1 is cross-object and
    // NOT excluded as covalent 1-2: it remains a reported clash.
    await session.executeCommand('clashes all');
    const d = getDomain(session);
    const src = d.objects.find((o) => o.id === 'm')!;
    const lig = d.objects.find((o) => o.name === 'lig_only')!;
    expect(pairsFromResult(d.results[d.results.length - 1]!.rows).has(pairKey(src.id, key('s1'), lig.id, key('l1')))).toBe(true);
  });

  it('removeObject and remove command prune interObjectBonds endpoints', async () => {
    const session = new StudioSession();
    const { obj, key } = makeTestObject(
      'r',
      [
        { label: 'p1', chain: 'A', resi: '1', resn: 'CYS', name: 'SG', elem: 'S', x: 0 },
        { label: 'l1', chain: 'B', resi: '5', resn: 'LIG', name: 'C1', x: 1.8 },
        { label: 'l2', chain: 'B', resi: '5', resn: 'LIG', name: 'C2', x: 3.2 },
      ],
      [],
    );
    obj.bonds = [{ a: key('p1'), b: key('l1') }];
    addObjToState(getDomain(session), obj);
    expect((await session.executeCommand('extract lig_part, resn LIG')).status).toBe('ok');
    expect(getDomain(session).interObjectBonds).toHaveLength(1);

    // Remove one linked endpoint from lig_part: link pruned by commitAtomRemovals.
    expect((await session.executeCommand('remove lig_part and name C1')).status).toBe('ok');
    expect(getDomain(session).interObjectBonds ?? []).toEqual([]);
  });

  it('create copies a subset without creating copy-to-source links (documented policy)', async () => {
    const session = new StudioSession();
    await session.loadFile(new File([readFixture()], 'covpl.cif'));
    const res = await session.executeCommand('create lig_copy, resn LIG');
    expect(res.status).toBe('ok');
    const domain = getDomain(session);
    expect(domain.objects).toHaveLength(2);
    expect(domain.interObjectBonds ?? []).toEqual([]);
    const copy = domain.objects.find((o) => o.name === 'lig_copy')!;
    const src = domain.objects.find((o) => o.name === 'covpl')!;
    // Source keeps its internal protein-ligand bond; copy has its own internal bonds.
    expect(src.bonds.some((b) => b.a.includes('CYS:SG') && b.b.includes('LIG:C1'))).toBe(true);
    expect(copy.bonds.some((b) => b.a.includes('LIG:C1') && b.b.includes('LIG:C2'))).toBe(true);
  });

  it('session.addInterObjectCovalentLink supports explicit links between separately loaded objects with undo/redo', async () => {
    const session = new StudioSession();
    const protPdb =
      'ATOM      1  SG  CYS A   1       0.000   0.000   0.000  1.00 20.00           S\n' +
      'ATOM      2  CA  ALA A   2      15.000   0.000   0.000  1.00 20.00           C\nEND\n';
    const ligPdb =
      'HETATM    1  C1  LIG L 101       1.800   0.000   0.000  1.00 20.00           C\n' +
      'HETATM    2  C9  LIG L 101      16.400   0.000   0.000  1.00 20.00           C\nEND\n';
    await session.openPdbText(protPdb, 'prot_sep');
    await session.openPdbText(ligPdb, 'lig_sep');
    const domain = getDomain(session);
    const [po, lo] = domain.objects;
    const sgKey = [...po.byKey.keys()].find((k) => k.includes(':SG'))!;
    const caKey = [...po.byKey.keys()].find((k) => k.includes(':CA'))!;
    const c1Key = [...lo.byKey.keys()].find((k) => k.includes(':C1'))!;
    const c9Key = [...lo.byKey.keys()].find((k) => k.includes(':C9'))!;

    // AC4: separate objects 1.8 A apart are clashes before explicit link.
    expect((await session.executeCommand('clashes all')).status).toBe('ok');
    expect(pairsFromResult(getDomain(session).results.at(-1)!.rows).has(pairKey(po.id, sgKey, lo.id, c1Key))).toBe(true);

    expect(session.addInterObjectCovalentLink(
      { objectId: po.id, atomKey: sgKey },
      { objectId: lo.id, atomKey: c1Key },
      { order: 1 },
    )).toBe(true);
    expect(getDomain(session).interObjectBonds).toHaveLength(1);

    await session.executeCommand('clashes all');
    const pairs = pairsFromResult(getDomain(session).results.at(-1)!.rows);
    expect(pairs.has(pairKey(po.id, sgKey, lo.id, c1Key))).toBe(false);
    expect(pairs.has(pairKey(po.id, caKey, lo.id, c9Key))).toBe(true);

    // Links survive subsequent unrelated commands (cloneDomain + transaction commit).
    await session.executeCommand('get_area all');
    expect((session as unknown as { domain: DomainState }).domain.interObjectBonds).toHaveLength(1);

    // Undo/redo of explicit link registration.
    await session.undo(); // undoes get_area
    await session.undo(); // undoes addInterObjectCovalentLink
    expect(getDomain(session).interObjectBonds ?? []).toEqual([]);
    await session.redo();
    expect(getDomain(session).interObjectBonds).toHaveLength(1);
  });
});

describe('AC1 real mmCIF fixture with explicit _struct_conn covale protein-ligand bond', () => {
  it('parses cross bond in single object, extract preserves it as interObjectBonds link and clashes honors it', async () => {
    const cifText = readFixture();

    // Direct headless Mol* load check (proves mmCIF _struct_conn covale bond exists pre-extract).
    const headless = await loadHeadlessStructure('covpl-probe', 'mmcif', cifText);
    const hasPreBond = headless.table.bonds.some(
      (b) =>
        (b.a === 'A:1:CYS:SG' && b.b === 'L:101:LIG:C1') ||
        (b.a === 'L:101:LIG:C1' && b.b === 'A:1:CYS:SG'),
    );
    expect(hasPreBond).toBe(true);

    const session = new StudioSession();
    const loaded = await session.loadFile(new File([cifText], 'covpl.cif'));
    expect(loaded.status).toBe('ok');
    const src = getDomain(session).objects[0]!;
    expect(getDomain(session).objects).toHaveLength(1);
    const srcId = src.id;
    const sgKey = 'A:1:CYS:SG';
    const cbKey = 'A:1:CYS:CB';
    const c1Key = 'L:101:LIG:C1';
    const c2Key = 'L:101:LIG:C2';
    const alaCaKey = 'A:2:ALA:CA';
    const c9Key = 'L:101:LIG:C9';

    // FIRST assert cross protein-ligand covalent bond exists in single loaded object.
    expect(hasBond(src.bonds, sgKey, c1Key)).toBe(true);
    expect(hasBond(src.bonds, c1Key, c2Key)).toBe(true);
    expect(hasBond(src.bonds, cbKey, c1Key)).toBe(false);

    // extract ligand into coexisting second object.
    const ext = await session.executeCommand('extract ligand_obj, resn LIG');
    expect(ext.status).toBe('ok');
    expect(getDomain(session).objects).toHaveLength(2);
    const protObj = getDomain(session).objects.find((o) => o.id === srcId)!;
    const ligObj = getDomain(session).objects.find((o) => o.name === 'ligand_obj')!;
    expect(protObj.byKey.has(c1Key)).toBe(false);
    expect(protObj.byKey.has(sgKey)).toBe(true);
    expect(ligObj.byKey.has(c1Key)).toBe(true);
    expect(ligObj.byKey.has(sgKey)).toBe(false);

    // Cross-object link recorded in DomainState, NOT in either obj.bonds.
    expect(getDomain(session).interObjectBonds).toHaveLength(1);
    const link = getDomain(session).interObjectBonds![0]!;
    expect(link.source).toBe('cut-bond');
    const endpoints = [link.a, link.b].sort((x, y) => x.objectId.localeCompare(y.objectId));
    expect(endpoints).toEqual(
      [
        { objectId: protObj.id, atomKey: sgKey },
        { objectId: ligObj.id, atomKey: c1Key },
      ].sort((x, y) => x.objectId.localeCompare(y.objectId)),
    );
    expect(protObj.byKey.has(link.a.atomKey) || protObj.byKey.has(link.b.atomKey)).toBe(true);
    expect(ligObj.byKey.has(link.a.atomKey) || ligObj.byKey.has(link.b.atomKey)).toBe(true);
    // No cross keys leaked into per-object bond tables.
    for (const b of protObj.bonds) {
      expect(protObj.byKey.has(b.a) && protObj.byKey.has(b.b)).toBe(true);
    }
    for (const b of ligObj.bonds) {
      expect(ligObj.byKey.has(b.a) && ligObj.byKey.has(b.b)).toBe(true);
    }
    expect(hasBond(ligObj.bonds, c1Key, c2Key)).toBe(true);

    // Default cutoff: linked 1-2 (SG-C1) and mixed 1-3 (CB-C1 via CB-SG bond + link) excluded;
    // ordinary nonbonded cross-object contact ALA CA - LIG C9 (2.10 A) still detected.
    await session.executeCommand('clashes all');
    const domainNow = (session as unknown as { domain: DomainState }).domain;
    const r22 = domainNow.results[domainNow.results.length - 1]!;
    const p22 = pairsFromResult(r22.rows);
    expect(p22.has(pairKey(protObj.id, sgKey, ligObj.id, c1Key))).toBe(false);
    expect(p22.has(pairKey(protObj.id, cbKey, ligObj.id, c1Key))).toBe(false);
    expect(p22.has(pairKey(protObj.id, alaCaKey, ligObj.id, c9Key))).toBe(true);
    expect(r22.subtitle).toContain('1 recorded inter-object covalent link');

    // At cutoff 2.5 A, cross-object 1-3 pair SG-C2 (2.36 A via link + ligand C1-C2 bond)
    // is also excluded while nonbonded ALA CA - C9 remains reported.
    await session.executeCommand('clashes all, 2.5');
    const domainAfter = (session as unknown as { domain: DomainState }).domain;
    const r25 = domainAfter.results[domainAfter.results.length - 1]!;
    const p25 = pairsFromResult(r25.rows);
    expect(p25.has(pairKey(protObj.id, sgKey, ligObj.id, c2Key))).toBe(false);
    expect(p25.has(pairKey(protObj.id, alaCaKey, ligObj.id, c9Key))).toBe(true);

    // Undo/redo of extract restores and re-establishes cross-object links cleanly.
    await session.undo();
    await session.redo();
    expect(getDomain(session).interObjectBonds).toHaveLength(1);

    // Multi-command script transaction (cloneDomain work state) preserves links.
    await session.executeScript('color red all\nclashes all', { atomic: true });
    expect(getDomain(session).interObjectBonds).toHaveLength(1);
    const batchClash = getDomain(session).results.at(-1)!;
    expect(pairsFromResult(batchClash.rows).has(pairKey(protObj.id, sgKey, ligObj.id, c1Key))).toBe(false);

    // Scene store/recall preserves topology links (scene stores styles/camera only).
    const sceneId = await session.captureScene('keep');
    await session.recallScene(sceneId);
    expect(getDomain(session).interObjectBonds).toHaveLength(1);

    // Project schema v1 policy: links (like runtime obj.bonds) are not serialized.
    const proj = serializeProject(getDomain(session), {
      profile: (session as unknown as { profile: Parameters<typeof serializeProject>[1]['profile'] }).profile,
    });
    expect(JSON.stringify(proj)).not.toContain('interObjectBonds');
    expect(proj.objects).toHaveLength(2);
  });

  it('uses exact oldToNewKey mapping for cut links even when chain collision remaps atom keys', async () => {
    const session = new StudioSession();

    const { obj: o1, key: k1 } = makeTestObject(
      'm1',
      [{ label: 'a', chain: 'A', resi: '1', resn: 'GLY', name: 'CA', x: 30, y: 0 }],
      [],
    );
    o1.bonds = [];
    const { obj: o2, key: k2 } = makeTestObject(
      'm2',
      [
        { label: 'stay', chain: 'A', resi: '2', resn: 'CYS', name: 'CB', x: 0, y: 0 },
        { label: 'move', chain: 'A', resi: '2', resn: 'CYS', name: 'SG', elem: 'S', x: 1.8, y: 0 },
      ],
      [],
    );
    o2.bonds = [{ a: k2('stay'), b: k2('move'), order: 1 }];
    addObjToState(getDomain(session), o1);
    addObjToState(getDomain(session), o2);
    // Both objects contribute chain A to the new merged object: o2's chain A
    // collides with o1's chain A and is remapped, changing SG's new atom key.
    const ext = await session.executeCommand(
      'extract merged, (m1 and name CA) or (m2 and name SG)',
    );
    expect(ext.status).toBe('ok');
    const domain = getDomain(session);
    const merged = domain.objects.find((o) => o.name === 'merged')!;
    expect(domain.interObjectBonds).toHaveLength(1);
    const link = domain.interObjectBonds![0]!;
    const newSide = link.a.objectId === merged.id ? link.a : link.b;
    const srcSide = link.a.objectId === merged.id ? link.b : link.a;
    expect(srcSide).toEqual({ objectId: o2.id, atomKey: k2('stay') });
    expect(merged.byKey.has(newSide.atomKey)).toBe(true);
    // Chain-remapped key differs from the original key and resolves to an S atom in merged.
    expect(newSide.atomKey).not.toBe(k2('move'));
    expect(merged.byKey.get(newSide.atomKey)!.elem).toBe('S');
    expect(k1('a')).toBeTruthy();
  });
});
