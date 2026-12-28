import { describe, expect, it } from 'vitest';

import type { AtomBond, AtomRecord } from '@/domain/atoms';
import { emptyDomain, type DomainObject, type DomainState } from '@/domain/state';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  SelectionError,
} from '@/selection/evaluate';

const OBJECT_ID = 'cache-obj';

/**
 * Build four atoms spaced 50 A apart so geometric bond inference can never
 * connect them: every assertion isolates the explicit bond table / graph cache.
 */
function makeAtoms(objectId = OBJECT_ID): AtomRecord[] {
  const specs = [
    { name: 'CA', resSeq: 1 },
    { name: 'CB', resSeq: 2 },
    { name: 'CG', resSeq: 3 },
    { name: 'CD', resSeq: 4 },
  ];
  return specs.map((spec, index) => {
    const key = `A:${spec.resSeq}:ALA:${spec.name}`;
    return {
      key,
      objectId,
      id: index + 1,
      chain: 'A',
      resi: String(spec.resSeq),
      resSeq: spec.resSeq,
      insCode: '',
      resn: 'ALA',
      name: spec.name,
      altloc: '',
      elem: 'C',
      x: index * 50,
      y: 0,
      z: 0,
      isPolymer: true,
      isSolvent: false,
      isOrganic: true,
      isHydrogen: false,
      residueKey: `A|${spec.resSeq}`,
      bfactor: 0,
      occupancy: 1,
      segi: '',
      ss: '',
    };
  });
}

function makeObject(atoms: AtomRecord[], bonds?: ReadonlyArray<AtomBond>): DomainObject {
  return {
    id: OBJECT_ID,
    name: OBJECT_ID,
    format: 'pdb',
    sourceText: '',
    revision: 1,
    atoms,
    byKey: new Map(atoms.map((atom) => [atom.key, atom])),
    // Runtime callers may omit bonds (undefined); buildBondGraph handles both.
    bonds: bonds as ReadonlyArray<AtomBond>,
    chains: ['A'],
    residueCount: atoms.length,
    hasLigand: false,
    hasPlddt: false,
    ligandInstances: [],
  };
}

function stateWith(objects: DomainObject[]): DomainState {
  const state = emptyDomain();
  state.objects.push(...objects);
  return state;
}

function keysOf(sel: Map<string, Set<string>>, objectId = OBJECT_ID): string[] {
  return [...(sel.get(objectId) ?? [])].sort();
}

function evaluateKeys(source: string, state: Pick<DomainState, 'objects' | 'currentSelection' | 'selections'>): string[] {
  return keysOf(evaluateSelectionText(source, createSelectionEvalContext(state)));
}

function neighborsOf(atoms: AtomRecord[], graph: ReadonlyMap<string, ReadonlySet<string>> | undefined, index: number): string[] {
  return [...(graph?.get(atoms[index]!.key) ?? [])].sort();
}

const keys = (atoms: AtomRecord[]) => atoms.map((a) => a.key);

describe('bond graph cache topology invalidation (#30)', () => {
  it('AC1/AC2: sees replaced bonds on the very next evaluation when atoms array is shared (new wrapper object)', () => {
    const atoms = makeAtoms();
    const [kA, kB, kC, kD] = keys(atoms);
    const bonds1: AtomBond[] = [{ a: kA, b: kB }];
    const obj1 = makeObject(atoms, bonds1);
    const state = stateWith([obj1]);

    const ctx1 = createSelectionEvalContext(state);
    expect(neighborsOf(atoms, ctx1.objects[0].bondNeighbors, 0)).toEqual([kB]);
    expect(evaluateKeys('bymolecule name CA', state)).toEqual([kA, kB].sort());
    expect(evaluateKeys('neighbor (name CA)', state)).toEqual([kB]);

    // Same atoms array reference, brand-new bonds array replacing connectivity.
    const bonds2: AtomBond[] = [{ a: kB, b: kC }];
    const obj2: DomainObject = { ...obj1, bonds: bonds2 };
    expect(obj2.atoms).toBe(atoms);
    state.objects[0] = obj2;

    const ctx2 = createSelectionEvalContext(state);
    expect(ctx2.objects[0].bondNeighbors).not.toBe(ctx1.objects[0].bondNeighbors);
    expect(neighborsOf(atoms, ctx2.objects[0].bondNeighbors, 0)).toEqual([]);
    expect(neighborsOf(atoms, ctx2.objects[0].bondNeighbors, 1)).toEqual([kC]);
    expect(neighborsOf(atoms, ctx2.objects[0].bondNeighbors, 2)).toEqual([kB]);
    expect(neighborsOf(atoms, ctx2.objects[0].bondNeighbors, 3)).toEqual([]);

    expect(evaluateKeys('bymolecule name CA', state)).toEqual([kA]);
    expect(evaluateKeys('bymolecule name CB', state)).toEqual([kB, kC].sort());
    expect(evaluateKeys('neighbor (name CA)', state)).toEqual([]);
    expect(evaluateKeys('neighbor (name CG)', state)).toEqual([kB]);
  });

  it('AC1/AC2: sees in-place obj.bonds property replacement on the same DomainObject reference', () => {
    const atoms = makeAtoms();
    const [kA, kB, kC] = keys(atoms);
    const obj = makeObject(atoms, [{ a: kA, b: kB }]);
    const state = stateWith([obj]);

    expect(evaluateKeys('bymolecule name CA', state)).toEqual([kA, kB].sort());
    const firstGraph = createSelectionEvalContext(state).objects[0].bondNeighbors;

    // Direct mutation of the bonds field on the same object (and same atoms array).
    obj.bonds = [{ a: kC, b: kA }];
    expect(state.objects[0]).toBe(obj);

    const nextGraph = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(nextGraph).not.toBe(firstGraph);
    expect(neighborsOf(atoms, nextGraph, 0)).toEqual([kC]);
    expect(neighborsOf(atoms, nextGraph, 1)).toEqual([]);
    expect(neighborsOf(atoms, nextGraph, 2)).toEqual([kA]);
    expect(evaluateKeys('bymolecule name CG', state)).toEqual([kA, kC].sort());
  });

  it('AC1: detects push/pop length changes even on the same bonds array reference', () => {
    const atoms = makeAtoms();
    const [kA, kB, kC] = keys(atoms);
    const bonds: AtomBond[] = [{ a: kA, b: kB }];
    const state = stateWith([makeObject(atoms, bonds)]);

    const graph1 = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(neighborsOf(atoms, graph1, 1)).toEqual([kA]);

    bonds.push({ a: kB, b: kC });
    const graph2 = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(graph2).not.toBe(graph1);
    expect(neighborsOf(atoms, graph2, 1)).toEqual([kA, kC].sort());
    expect(neighborsOf(atoms, graph2, 2)).toEqual([kB]);
    // Unchanged since the push: subsequent context hits the rebuilt graph.
    expect(createSelectionEvalContext(state).objects[0].bondNeighbors).toBe(graph2);

    bonds.pop();
    const graph3 = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(graph3).not.toBe(graph2);
    expect(neighborsOf(atoms, graph3, 1)).toEqual([kA]);
    expect(neighborsOf(atoms, graph3, 2)).toEqual([]);
  });

  it('AC2: replacing populated bonds with [] yields an empty graph (no stale edges) and never throws for neighbor/bound_to', () => {
    const atoms = makeAtoms();
    const [kA, kB] = keys(atoms);
    const obj = makeObject(atoms, [{ a: kA, b: kB }]);
    const state = stateWith([obj]);

    expect(createSelectionEvalContext(state).objects[0].bondNeighbors?.size).toBe(2);
    const populatedGraph = createSelectionEvalContext(state).objects[0].bondNeighbors;

    state.objects[0] = { ...obj, bonds: [] };
    const emptyCtx = createSelectionEvalContext(state);
    const emptyGraph = emptyCtx.objects[0].bondNeighbors;
    expect(emptyGraph).toBeDefined();
    expect(emptyGraph).not.toBe(populatedGraph);
    expect(emptyGraph?.size).toBe(0);
    expect(evaluateKeys('neighbor (name CA)', state)).toEqual([]);
    expect(evaluateKeys('bound_to (name CA)', state)).toEqual([]);

    // Transitioning back from [] to a new non-empty bond table also misses cleanly.
    state.objects[0] = { ...obj, bonds: [{ a: kB, b: atoms[2]!.key }] };
    const restoredGraph = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(restoredGraph).toBeDefined();
    expect(restoredGraph).not.toBe(emptyGraph);
    expect(neighborsOf(atoms, restoredGraph, 1)).toEqual([atoms[2]!.key]);
  });

  it('missing bonds (undefined) stays uncached/undefined, preserves exact error contract, and does not poison later bonds', () => {
    const atoms = makeAtoms();
    const [kA, kC] = keys(atoms);
    const obj = makeObject(atoms, undefined);
    const state = stateWith([obj]);

    const missingCtx1 = createSelectionEvalContext(state);
    const missingCtx2 = createSelectionEvalContext(state);
    expect(missingCtx1.objects[0].bondNeighbors).toBeUndefined();
    expect(missingCtx2.objects[0].bondNeighbors).toBeUndefined();

    const exactMessage = `Bond connectivity is unavailable for object '${OBJECT_ID}' (neighbor/bound_to require a bond graph).`;
    for (const expr of ['neighbor (name CA)', 'bound_to (name CA)']) {
      try {
        evaluateSelectionText(expr, missingCtx1);
        expect.unreachable(`expected ${expr} to throw`);
      } catch (error) {
        expect(error).toBeInstanceOf(SelectionError);
        expect((error as Error).message).toBe(exactMessage);
      }
    }

    // Later populated bonds on the same atoms array must not hit a stale undefined/empty entry.
    state.objects[0] = { ...obj, bonds: [{ a: kA, b: kC }] };
    const populated = createSelectionEvalContext(state);
    expect(populated.objects[0].bondNeighbors).toBeDefined();
    expect(neighborsOf(atoms, populated.objects[0].bondNeighbors, 0)).toEqual([kC]);
    expect(evaluateKeys('neighbor (name CA)', state)).toEqual([kC]);
  });

  it('AC3: invalidates by immutable topology identity across sequential bondsA -> bondsB -> bondsC and equal-length replacements', () => {
    const atoms = makeAtoms();
    const [kA, kB, kC, kD] = keys(atoms);
    const bondsA: AtomBond[] = [{ a: kA, b: kB }];
    const bondsB: AtomBond[] = [{ a: kB, b: kC }];
    const bondsC: AtomBond[] = [{ a: kC, b: kD }];

    const state = stateWith([makeObject(atoms, bondsA)]);
    const seenGraphs = new Set<unknown>();
    const steps: Array<{ bonds: AtomBond[]; centerIndex: number; neighbor: string; isolatedIndex: number }> = [
      { bonds: bondsA, centerIndex: 0, neighbor: kB, isolatedIndex: 2 },
      { bonds: bondsB, centerIndex: 1, neighbor: kC, isolatedIndex: 0 },
      { bonds: bondsC, centerIndex: 2, neighbor: kD, isolatedIndex: 1 },
    ];

    for (const step of steps) {
      state.objects[0] = { ...state.objects[0]!, atoms, bonds: step.bonds };
      expect(state.objects[0]!.atoms).toBe(atoms);
      const ctx = createSelectionEvalContext(state);
      const graph = ctx.objects[0].bondNeighbors;
      expect(graph).toBeDefined();
      expect(seenGraphs.has(graph)).toBe(false);
      seenGraphs.add(graph);
      expect(neighborsOf(atoms, graph, step.centerIndex)).toEqual([step.neighbor]);
      expect(neighborsOf(atoms, graph, step.isolatedIndex)).toEqual([]);
    }

    // Equal-length replacement: same length (1), different array reference -> must rebuild.
    const sameLengthReplacement = bondsC.map(() => ({ a: kA, b: kD }));
    expect(sameLengthReplacement).toHaveLength(bondsC.length);
    state.objects[0] = { ...state.objects[0]!, bonds: sameLengthReplacement };
    const replacedGraph = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(seenGraphs.has(replacedGraph)).toBe(false);
    expect(neighborsOf(atoms, replacedGraph, 0)).toEqual([kD]);
    expect(neighborsOf(atoms, replacedGraph, 2)).toEqual([]);
  });

  it('AC2: remove/extract/create-style derived bond tables on shared atoms never reuse parent topology', () => {
    const atoms = makeAtoms();
    const [kA, kB, kC, kD] = keys(atoms);
    const parentBonds: AtomBond[] = [
      { a: kA, b: kB },
      { a: kB, b: kC },
      { a: kC, b: kD },
    ];
    const parentObj = makeObject(atoms, parentBonds);
    const state = stateWith([parentObj]);
    expect(evaluateKeys('bymolecule name CA', state)).toEqual([kA, kB, kC, kD].sort());

    // remove-style: bonds filtered down to surviving keys while atoms array is reused.
    const survivingBonds = parentBonds.filter((b) => b.a !== kD && b.b !== kD);
    const afterRemove = { ...parentObj, atoms, bonds: survivingBonds };
    state.objects[0] = afterRemove;
    expect(evaluateKeys('neighbor (name CD)', state)).toEqual([]);
    expect(evaluateKeys('neighbor (name CG)', state)).toEqual([kB]);
    expect(evaluateKeys('bymolecule name CA', state)).toEqual([kA, kB, kC].sort());

    // extract/create-style: fresh bond array built from a subset (copy) on the same atoms reference.
    const extractedBonds: AtomBond[] = parentBonds
      .filter((b) => (b.a === kC && b.b === kD) || (b.a === kD && b.b === kC))
      .map((b) => ({ ...b }));
    state.objects = [afterRemove, { ...makeObject(atoms, extractedBonds), id: 'extracted' }];
    const multiCtx = createSelectionEvalContext(state);
    expect(neighborsOf(atoms, multiCtx.objects[0].bondNeighbors, 2)).toEqual([kB]);
    expect(neighborsOf(atoms, multiCtx.objects[1].bondNeighbors, 2)).toEqual([kD]);
    expect(neighborsOf(atoms, multiCtx.objects[1].bondNeighbors, 0)).toEqual([]);
    expect(keysOf(evaluateSelectionText('bymolecule name CA', multiCtx), 'extracted')).toEqual([kA]);
  });

  it('AC4: repeated evaluations with unchanged topology return the identical cached graph Map', () => {
    const atoms = makeAtoms();
    const [kA, kB, kC] = keys(atoms);
    const bonds: AtomBond[] = [
      { a: kA, b: kB },
      { a: kB, b: kC },
    ];
    const obj = makeObject(atoms, bonds);
    const state = stateWith([obj]);

    const ctx1 = createSelectionEvalContext(state);
    const graph1 = ctx1.objects[0].bondNeighbors;
    expect(graph1).toBeDefined();

    // Same state and fresh wrapper object both reuse the same (atoms, bonds) identity.
    expect(createSelectionEvalContext(state).objects[0].bondNeighbors).toBe(graph1);
    expect(createSelectionEvalContext(stateWith([{ ...obj }])).objects[0].bondNeighbors).toBe(graph1);

    // Running selections repeatedly neither evicts nor mutates the cached graph.
    const before = evaluateSelectionText('bymolecule name CA', ctx1);
    for (let i = 0; i < 10; i++) {
      const ctx = createSelectionEvalContext(state);
      expect(ctx.objects[0].bondNeighbors).toBe(graph1);
      expect(keysOf(evaluateSelectionText('bymolecule name CA', ctx))).toEqual(keysOf(before));
    }
    expect(ctx1.objects[0].bondNeighbors).toBe(graph1);

    // After an invalidation, caching resumes normally for the new topology.
    const bonds2: AtomBond[] = [{ a: kB, b: kC }];
    state.objects[0] = { ...obj, bonds: bonds2 };
    const ctxNew1 = createSelectionEvalContext(state);
    const graph2 = ctxNew1.objects[0].bondNeighbors;
    expect(graph2).toBeDefined();
    expect(graph2).not.toBe(graph1);
    expect(createSelectionEvalContext(state).objects[0].bondNeighbors).toBe(graph2);
    expect(createSelectionEvalContext(stateWith([{ ...obj, bonds: bonds2 }])).objects[0].bondNeighbors).toBe(graph2);
  });

  it('AC4: large bond graph context rebuilds hit the O(1) cache path repeatedly', () => {
    const count = 5000;
    const base = makeAtoms();
    const atoms: AtomRecord[] = Array.from({ length: count }, (_, i) => ({
      ...base[i % base.length]!,
      key: `A:${i + 1}:ALA:C${i}`,
      id: i + 1,
      resSeq: i + 1,
      resi: String(i + 1),
      name: `C${i}`,
      residueKey: `A|${i + 1}`,
      x: i * 50,
    }));
    const bonds: AtomBond[] = [];
    for (let i = 0; i < count - 1; i++) bonds.push({ a: atoms[i]!.key, b: atoms[i + 1]!.key });
    const state = stateWith([makeObject(atoms, bonds)]);

    const first = createSelectionEvalContext(state).objects[0].bondNeighbors;
    expect(first?.size).toBe(count);
    for (let i = 0; i < 30; i++) {
      expect(createSelectionEvalContext(state).objects[0].bondNeighbors).toBe(first);
    }
  });
});
