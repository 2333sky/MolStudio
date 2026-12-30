import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { atomPositionsByKey, finalizeAtoms, type AtomRecord, type AtomSelection, type RawAtom } from '@/domain/atoms';
import { createDomainObject, emptyDomain, type DomainObject, type DomainState } from '@/domain/state';
import { residueOneLetter } from '@/domain/constants';
import type { SequenceResidueView } from '@/domain/types';
import { countSelectionResidues, filterSelectionToObjects } from '@/selection/evaluate';
import { computeHeadlessInteractions, findClosestAtomPair, loadHeadlessStructure } from '@/engine/molstarCore';
import { deriveView, type DeriveInput } from '@/stores/derive';

// ---------------------------------------------------------------------------
// Golden equivalence for Stage 2 selection / deriveView caches and lazy posByKey.
// Uses only committed git fixtures and deterministic LCG synthetic domains.
// ---------------------------------------------------------------------------

function makeLcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function referenceCountSelectionResidues(sel: AtomSelection, objects: Array<{ id: string; atoms: AtomRecord[] }>): number {
  let count = 0;
  for (const [objectId, keys] of sel) {
    const obj = objects.find((o) => o.id === objectId);
    if (!obj) continue;
    const residueKeys = new Set<string>();
    for (const atom of obj.atoms) if (keys.has(atom.key)) residueKeys.add(atom.residueKey);
    count += residueKeys.size;
  }
  return count;
}

function referenceFilterSelectionToObjects(sel: AtomSelection, objects: Array<{ id: string; atoms: AtomRecord[] }>): AtomSelection {
  const out: AtomSelection = new Map();
  for (const obj of objects) {
    const keys = sel.get(obj.id);
    if (!keys || !keys.size) continue;
    const alive = new Set<string>();
    for (const atom of obj.atoms) if (keys.has(atom.key)) alive.add(atom.key);
    if (alive.size) out.set(obj.id, alive);
  }
  return out;
}

function referenceChainsAndSequences(domain: DomainState, hover: AtomSelection | null = null) {
  const chains: Array<{ objectId: string; chain: string; atomCount: number; selectedAtomCount: number }> = [];
  const sequences: Array<{ objectId: string; chain: string; residues: SequenceResidueView[] }> = [];
  for (const obj of domain.objects) {
    const sel = domain.currentSelection.get(obj.id);
    const hovered = hover?.get(obj.id);
    const residueMaps = new Map<string, Map<string, SequenceResidueView>>();
    for (const chain of obj.chains) residueMaps.set(chain, new Map());
    for (const atom of obj.atoms) {
      if (atom.isSolvent) continue;
      const residues = residueMaps.get(atom.chain);
      if (!residues) continue;
      let entry = residues.get(atom.residueKey);
      if (!entry) {
        const oneLetter = residueOneLetter(atom.resn);
        entry = {
          resi: atom.resi,
          resn: atom.resn,
          code: oneLetter === 'X' ? atom.resn : oneLetter,
          selected: false,
          polymer: atom.isPolymer,
        };
        residues.set(atom.residueKey, entry);
      }
      if (sel?.has(atom.key)) entry.selected = true;
      if (hovered?.has(atom.key)) entry.hovered = true;
    }
    for (const chain of obj.chains) {
      let atomCount = 0;
      let selectedAtomCount = 0;
      for (const atom of obj.atoms) {
        if (atom.chain !== chain) continue;
        atomCount++;
        if (sel?.has(atom.key)) selectedAtomCount++;
      }
      if (atomCount > 0) chains.push({ objectId: obj.id, chain, atomCount, selectedAtomCount });
      const residues = residueMaps.get(chain);
      if (residues && residues.size > 0) {
        sequences.push({ objectId: obj.id, chain, residues: [...residues.values()] });
      }
    }
  }
  return { chains, sequences };
}

function makeDeriveInput(domain: DomainState, hover: AtomSelection | null = null): DeriveInput {
  return {
    domain,
    hover,
    viewerReady: true,
    busy: null,
    consoleLog: [],
    scriptLines: [],
    events: [],
    commandHistory: [],
    ghostEcho: null,
    activeTool: null,
    toolPanel: null,
    pickGranularity: 'atom',
    pickMode: 'replace',
    measureKind: 'distance',
    measurePicks: [],
    snap: null,
    xrayPeek: false,
    profile: 'default',
    drawer: { open: false, tab: 'console' },
    rightCollapsed: false,
    sequenceVisible: true,
    contextMenu: null,
    toast: null,
    canUndo: false,
    canRedo: false,
    activeResultId: null,
    dirty: false,
  } as unknown as DeriveInput;
}

function makeDomainObjectFromTable(id: string, table: ReturnType<typeof finalizeAtoms>, format: 'pdb' | 'mmcif' = 'pdb'): DomainObject {
  const { object } = createDomainObject({
    id,
    name: id,
    format,
    sourceText: 'END\n',
    info: { table, warnings: [], hasLigand: false, hasPlddt: false },
  });
  return object;
}

describe('atomPositionsByKey lazy ReadonlyMap view', () => {
  it('matches an eager Map for all ReadonlyMap operations and findClosestAtomPair distances', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('u', 'pdb', text);
    const view = loaded.posByKey;
    const eager = new Map<string, { x: number; y: number; z: number }>();
    for (const a of loaded.table.atoms) eager.set(a.key, { x: a.x, y: a.y, z: a.z });

    expect(view.size).toBe(eager.size);
    expect([...view]).toEqual([...eager]);
    expect(Array.from(view.entries())).toEqual(Array.from(eager.entries()));
    expect([...view.keys()]).toEqual([...eager.keys()]);
    expect([...view.values()]).toEqual([...eager.values()]);
    expect((view as any)[Symbol.toStringTag]).toBe('Map');
    for (let i = 0; i < loaded.table.atoms.length; i += 37) {
      const key = loaded.table.atoms[i]!.key;
      expect(view.get(key)).toEqual(eager.get(key));
      expect(view.has(key)).toBe(true);
    }
    expect(view.get('missing:key')).toBeUndefined();
    expect(view.has('missing:key')).toBe(false);

    const orderView: string[] = [];
    const orderEager: string[] = [];
    const ctx = { tag: 7 };
    const fn = function (this: typeof ctx, v: { x: number; y: number; z: number }, k: string, m: ReadonlyMap<string, { x: number; y: number; z: number }>) {
      expect(this).toBe(ctx);
      expect(m).toBe(view);
      expect(v).toEqual(eager.get(k));
      orderView.push(k);
    };
    view.forEach(fn, ctx);
    eager.forEach((v, k) => orderEager.push(k));
    expect(orderView).toEqual(orderEager);

    // Factory returns same semantics.
    const view2 = atomPositionsByKey(loaded.table.byKey);
    expect([...view2]).toEqual([...eager]);

    const polymerKeys = loaded.table.atoms.filter((a) => a.isPolymer).map((a) => a.key);
    const aKeys = polymerKeys.filter((_, i) => i % 2 === 0).slice(0, 80);
    const bKeys = polymerKeys.filter((_, i) => i % 2 === 1).slice(0, 80);
    expect(findClosestAtomPair(view, aKeys, bKeys)).toEqual(findClosestAtomPair(eager, aKeys, bKeys));
    expect(findClosestAtomPair(view, aKeys, bKeys)!.distance).toBe(findClosestAtomPair(eager, aKeys, bKeys)!.distance);
  });

  it('produces identical headless NCI outputs (exact distances and order) with lazy vs eager posByKey', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const ligandKeys = new Set(loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key));
    expect(ligandKeys.size).toBeGreaterThan(0);
    const ligand = new Map([['hsg', ligandKeys]]);
    const eager = new Map<string, { x: number; y: number; z: number }>();
    for (const a of loaded.table.atoms) eager.set(a.key, { x: a.x, y: a.y, z: a.z });

    const withLazy = await computeHeadlessInteractions(new Map([['hsg', loaded]]), ligand, 4.0);
    const withEager = await computeHeadlessInteractions(
      new Map([['hsg', { ...loaded, posByKey: eager }]]),
      ligand,
      4.0,
    );
    expect(withLazy.length).toBeGreaterThan(0);
    expect(withLazy).toEqual(withEager);
    expect(JSON.stringify(withLazy)).toBe(JSON.stringify(withEager));
  });
});

describe('countSelectionResidues / filterSelectionToObjects golden equivalence', () => {
  it('matches baseline loops across sparse, dense, stale, and foreign keys on a real fixture', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('u', 'pdb', text);
    const obj = makeDomainObjectFromTable('u', loaded.table);
    obj.chains = [...obj.chains, 'EMPTY'];
    const objects = [obj];
    const allKeys = obj.atoms.map((a) => a.key);
    const rand = makeLcg(12345);

    const fractions = [0, 0.0005, 0.002, 0.01, 0.1, 0.49, 0.51, 0.9, 1];
    for (const frac of fractions) {
      const chosen: string[] = [];
      for (const k of allKeys) if (rand() < frac) chosen.push(k);
      chosen.push('STALE:1:ALA:CA', 'A:999999:HOH:O', `${allKeys[0]}#2`);
      const sel: AtomSelection = new Map([
        ['u', new Set(chosen)],
        ['nonexistent-object', new Set(['x'])],
      ]);
      expect(countSelectionResidues(sel, objects)).toBe(referenceCountSelectionResidues(sel, objects));
      expect(filterSelectionToObjects(sel, objects)).toEqual(referenceFilterSelectionToObjects(sel, objects));
    }
    expect(filterSelectionToObjects(new Map([['u', new Set<string>()]]), objects).size).toBe(0);
  });

  it('falls back safely when atom keys are not unique or byKey/atoms diverge, and refreshes on COW replacement', () => {
    const base = makeDomainObjectFromTable(
      'syn',
      finalizeAtoms(
        'syn',
        Array.from({ length: 40 }, (_, i): RawAtom => ({
          id: i + 1,
          chain: 'A',
          resSeq: i + 1,
          insCode: '',
          resn: 'ALA',
          name: 'CA',
          altloc: '',
          elem: 'C',
          x: i,
          y: 0,
          z: 0,
          isPolymer: true,
          isSolvent: false,
        })),
        [],
      ),
    );
    const obj: DomainObject = { ...base };
    const objects = [obj];
    const sel: AtomSelection = new Map([['syn', new Set(obj.atoms.slice(0, 3).map((a) => a.key).concat('stale'))]]);

    // Warm caches.
    expect(filterSelectionToObjects(sel, objects)).toEqual(referenceFilterSelectionToObjects(sel, objects));
    expect(countSelectionResidues(sel, objects)).toBe(referenceCountSelectionResidues(sel, objects));

    // Duplicate atom keys (map.size !== atoms.length) with distinct residueKeys.
    const dupA: AtomRecord = { ...obj.atoms[0]!, key: 'DUP', residueKey: 'A|1' };
    const dupB: AtomRecord = { ...obj.atoms[1]!, key: 'DUP', residueKey: 'A|2' };
    obj.atoms = [dupA, dupB, ...obj.atoms.slice(2)];
    const dupSel: AtomSelection = new Map([['syn', new Set(['DUP', 'stale'])]]);
    expect(filterSelectionToObjects(dupSel, objects)).toEqual(referenceFilterSelectionToObjects(dupSel, objects));
    expect(countSelectionResidues(dupSel, objects)).toBe(referenceCountSelectionResidues(dupSel, objects));

    // Copy-on-write replacement must invalidate cached lookups.
    obj.atoms = obj.atoms.map((a, i) => (i === 0 ? { ...a, key: 'NEWKEY' } : a));
    const cowSel: AtomSelection = new Map([['syn', new Set(['NEWKEY', 'DUP'])]]);
    expect(filterSelectionToObjects(cowSel, objects)).toEqual(referenceFilterSelectionToObjects(cowSel, objects));
    expect(countSelectionResidues(cowSel, objects)).toBe(referenceCountSelectionResidues(cowSel, objects));
  });
});

describe('deriveView chains/sequences cached templates vs baseline', () => {
  it('matches baseline toEqual and JSON serialization across randomized sparse/dense selections and hover', () => {
    const rand = makeLcg(777);
    const resns = ['ALA', 'GLY', 'PHE', 'HOH', 'HEM', 'MSE'];

    for (let trial = 0; trial < 40; trial++) {
      const objects: DomainObject[] = [];
      for (let oi = 0; oi < 2; oi++) {
        const id = `obj${oi}`;
        const specs: RawAtom[] = [];
        for (const cd of [{ chain: 'A', n: 12 }, { chain: 'W', n: 3 }, { chain: 'L', n: 2 }]) {
          for (let r = 1; r <= cd.n; r++) {
            const resn = cd.chain === 'W' ? 'HOH' : cd.chain === 'L' ? 'HEM' : resns[Math.floor(rand() * 4)]!;
            for (const name of ['N', 'CA', 'C', 'O']) {
              specs.push({
                id: specs.length + 1,
                chain: cd.chain,
                resSeq: r,
                insCode: '',
                resn,
                name,
                altloc: '',
                elem: name === 'O' ? 'O' : name === 'N' ? 'N' : 'C',
                x: specs.length * 1.3,
                y: 0,
                z: 0,
                isPolymer: cd.chain === 'A',
                isSolvent: resn === 'HOH',
              });
            }
          }
        }
        const table = finalizeAtoms(id, specs, []);
        const obj = makeDomainObjectFromTable(id, table);
        obj.chains = [...obj.chains, 'E'];
        objects.push(obj);
      }

      const domain: DomainState = { ...emptyDomain(), objects };
      for (const obj of objects) {
        const mode = trial % 4;
        const p = mode === 0 ? 0 : mode === 1 ? 0.001 : mode === 2 ? 0.08 : 0.65;
        domain.currentSelection.set(
          obj.id,
          new Set(obj.atoms.filter(() => rand() < p).map((a) => a.key).concat(['STALE:1:ALA:CA'])),
        );
      }
      const hover: AtomSelection = new Map(
        objects.map((obj) => [
          obj.id,
          new Set(obj.atoms.filter(() => rand() < (trial % 2 === 0 ? 0.005 : 0.4)).map((a) => a.key)),
        ]),
      );

      const view = deriveView(makeDeriveInput(domain, hover));
      const ref = referenceChainsAndSequences(domain, hover);
      expect(view.chains).toEqual(ref.chains);
      expect(view.sequences).toEqual(ref.sequences);
      expect(JSON.stringify({ chains: view.chains, sequences: view.sequences })).toBe(
        JSON.stringify({ chains: ref.chains, sequences: ref.sequences }),
      );

      // Mutating returned arrays/objects must never corrupt cached templates.
      if (view.sequences[0]) {
        view.sequences[0].residues.push({ resi: 'bogus', resn: 'XXX', code: 'B', selected: true, polymer: false, hovered: true });
        view.sequences[0].residues[0]!.selected = true;
        view.sequences[0].residues[0]!.hovered = true;
      }
      const again = deriveView(makeDeriveInput(domain, hover));
      expect(again.sequences).toEqual(ref.sequences);

      // Changing chain list on the same atoms array invalidates template cache.
      const obj0 = objects[0]!;
      obj0.chains = [...obj0.chains].reverse();
      const reversed = deriveView(makeDeriveInput(domain, hover));
      const refReversed = referenceChainsAndSequences(domain, hover);
      expect(reversed.chains).toEqual(refReversed.chains);
      expect(reversed.sequences).toEqual(refReversed.sequences);

      // Inconsistent byKey (size mismatch) forces safe dense scan.
      obj0.byKey = new Map([...obj0.byKey].slice(0, 3));
      const fallback = deriveView(makeDeriveInput(domain, hover));
      expect(fallback.chains).toEqual(refReversed.chains);
      expect(fallback.sequences).toEqual(refReversed.sequences);
    }
  });
});
