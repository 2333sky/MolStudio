import { describe, expect, it, vi } from 'vitest';

import type { AtomBond, AtomRecord, AtomTable } from '@/domain/atoms';
import * as bondsModule from '@/domain/bonds';
import { parsePdbStructureFallback } from '@/domain/pdb';
import {
  cloneDomain,
  createDomainObject,
  emptyDomain,
  type BondTopologyStatus,
  type DomainObject,
  type DomainState,
} from '@/domain/state';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
  type SelectionEvalContext,
  type SelectionSourceObject,
} from '@/selection/evaluate';

function makeAtom(
  objectId: string,
  localId: string,
  name: string,
  x: number,
  y = 0,
  z = 0,
  overrides: Partial<AtomRecord> = {},
): AtomRecord {
  const key = `${objectId}:${localId}`;
  return {
    key,
    objectId,
    id: 1,
    chain: 'A',
    resi: '1',
    resSeq: 1,
    insCode: '',
    resn: 'LIG',
    name,
    altloc: '',
    elem: 'C',
    x,
    y,
    z,
    isPolymer: false,
    isSolvent: false,
    isOrganic: true,
    isHydrogen: false,
    residueKey: 'A|1',
    bfactor: 20,
    occupancy: 1,
    segi: '',
    ss: '',
    ...overrides,
  };
}

function makeTable(atoms: AtomRecord[], bonds: ReadonlyArray<AtomBond> = []): AtomTable {
  return {
    atoms,
    byKey: new Map(atoms.map((a) => [a.key, a])),
    chains: [...new Set(atoms.map((a) => a.chain))],
    residueCount: new Set(atoms.map((a) => a.residueKey)).size,
    bonds: [...bonds],
  };
}

function makeDomainObject(
  id: string,
  atoms: AtomRecord[],
  options: {
    bonds?: ReadonlyArray<AtomBond>;
    tableBonds?: AtomBond[];
    bondTopologyStatus?: BondTopologyStatus;
    omitInfoBonds?: boolean;
  } = {},
): DomainObject {
  const table = makeTable(atoms, options.tableBonds ?? options.bonds ?? []);
  const { object } = createDomainObject({
    id,
    name: id,
    format: 'pdb',
    sourceText: '',
    info: {
      table,
      ...(options.omitInfoBonds ? {} : { bonds: options.bonds ?? [] }),
      ...(options.bondTopologyStatus !== undefined
        ? { bondTopologyStatus: options.bondTopologyStatus }
        : {}),
      warnings: [],
      hasLigand: true,
      hasPlddt: false,
    },
  });
  return object;
}

function domainContext(objects: DomainObject[]): {
  state: DomainState;
  ctx: SelectionEvalContext;
} {
  const state = emptyDomain();
  state.objects = [...objects];
  return { state, ctx: createSelectionEvalContext(state) };
}

function directContext(objects: SelectionSourceObject[]): SelectionEvalContext {
  return { objects, currentSelection: new Map(), resolveNamed: () => undefined };
}

function keysOf(sel: Map<string, Set<string>>, objectId: string): string[] {
  return [...(sel.get(objectId) ?? [])].sort();
}

/** Two carbon atoms 1.40 A apart: geometric inference links them, an empty authoritative graph does not. */
function pairFixture(objectId = 'pair') {
  const a = makeAtom(objectId, 'c1', 'C1', 0);
  const b = makeAtom(objectId, 'c2', 'C2', 1.4);
  return { atoms: [a, b], kA: a.key, kB: b.key };
}

/** Three carbon atoms along x at 1.40 A spacing (A-B-C): geometry links A-B and B-C. */
function tripleFixture(objectId = 'triple') {
  const a = makeAtom(objectId, 'c1', 'C1', 0);
  const b = makeAtom(objectId, 'c2', 'C2', 1.4);
  const c = makeAtom(objectId, 'c3', 'C3', 2.8);
  return { atoms: [a, b, c], kA: a.key, kB: b.key, kC: c.key };
}

const MISSING_BOND_MESSAGE = (id: string) =>
  new RegExp(
    `^Bond connectivity is unavailable for object '${id}' \\(neighbor/bound_to require a bond graph\\)\\.$`,
  );

describe('bymolecule topology status / fallback (#29)', () => {
  describe('AC1 — absent bonds and an empty bond array', () => {
    it('direct SelectionSourceObject without bondNeighbors or status falls back to geometric inference', () => {
      const { atoms, kA, kB } = pairFixture();
      const ctx = directContext([{ id: 'pair', name: 'pair', atoms }]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'pair')).toEqual(
        [kA, kB].sort(),
      );
      expect(keysOf(evaluateSelectionText('bymolecule name C2', ctx), 'pair')).toEqual(
        [kA, kB].sort(),
      );
    });

    it('DomainObject unavailable status runs local bymolecule inference without enabling neighbor/bound_to', () => {
      const { atoms, kA, kB } = pairFixture();
      const object = makeDomainObject('pair', atoms, {
        bonds: [],
        bondTopologyStatus: 'unavailable',
      });
      expect(object.bonds).toEqual([]);
      expect(Array.isArray(object.bonds)).toBe(true);

      const { ctx } = domainContext([object]);
      expect(ctx.objects[0]!.bondTopologyStatus).toBe('unavailable');
      expect(ctx.objects[0]!.bondNeighbors).toBeUndefined();
      expect(ctx.objects[0]!.covalentNeighbors).toBeUndefined();

      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'pair')).toEqual(
        [kA, kB].sort(),
      );
      expect(() => evaluateSelectionText('neighbor name C1', ctx)).toThrowError(
        MISSING_BOND_MESSAGE('pair'),
      );
      expect(() => evaluateSelectionText('bound_to name C1', ctx)).toThrowError(
        MISSING_BOND_MESSAGE('pair'),
      );

      // Direct source object with 'unavailable' status also prefers inference even if a map is passed.
      const direct = directContext([
        {
          id: 'pair',
          atoms,
          bondTopologyStatus: 'unavailable',
          bondNeighbors: new Map(),
          covalentNeighbors: new Map(),
        },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', direct), 'pair')).toEqual(
        [kA, kB].sort(),
      );
    });

    it('authoritative empty bond array never infers edges on the 1.40 A carbon pair', () => {
      const { atoms, kA, kB } = pairFixture();

      // Explicit info.bonds: [] with explicit status.
      const explicit = makeDomainObject('pair', atoms, {
        bonds: [],
        bondTopologyStatus: 'authoritative',
      });
      const ctxExplicit = domainContext([explicit]).ctx;
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctxExplicit), 'pair')).toEqual([kA]);
      expect(keysOf(evaluateSelectionText('bymolecule name C2', ctxExplicit), 'pair')).toEqual([kB]);

      // info.bonds omitted, table.bonds: [], explicit authoritative status.
      const tableOnly = makeDomainObject('pair', atoms, {
        tableBonds: [],
        omitInfoBonds: true,
        bondTopologyStatus: 'authoritative',
      });
      const ctxTable = domainContext([tableOnly]).ctx;
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctxTable), 'pair')).toEqual([kA]);

      // info.bonds omitted and status omitted: createDomainObject defaults to 'authoritative'.
      const defaulted = makeDomainObject('pair', atoms, { tableBonds: [], omitInfoBonds: true });
      expect(Array.isArray(defaulted.bonds)).toBe(true);
      expect(defaulted.bondTopologyStatus).toBe('authoritative');
      const ctxDefault = domainContext([defaulted]).ctx;
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctxDefault), 'pair')).toEqual([kA]);

      // Direct SelectionSourceObject with an explicit empty Map (and no status) is also authoritative-as-given.
      const direct = directContext([
        { id: 'pair', atoms, bondNeighbors: new Map() },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', direct), 'pair')).toEqual([kA]);
    });
  });

  describe('AC2 — geometric inference is used only when topology is genuinely unavailable', () => {
    it('matrix over 3 collinear carbons: unavailable/absent infers A-B-C, authoritative never adds C', () => {
      const { atoms, kA, kB, kC } = tripleFixture();
      const bonds: AtomBond[] = [{ a: kA, b: kB }];

      const unavailableDomain = domainContext([
        makeDomainObject('triple', atoms, { bonds, bondTopologyStatus: 'unavailable' }),
      ]).ctx;
      expect(keysOf(evaluateSelectionText('bymolecule name C1', unavailableDomain), 'triple')).toEqual(
        [kA, kB, kC].sort(),
      );

      const authoritativeDomain = domainContext([
        makeDomainObject('triple', atoms, { bonds, bondTopologyStatus: 'authoritative' }),
      ]).ctx;
      expect(
        keysOf(evaluateSelectionText('bymolecule name C1', authoritativeDomain), 'triple'),
      ).toEqual([kA, kB].sort());

      const neighbors = new Map<string, Set<string>>([
        [kA, new Set([kB])],
        [kB, new Set([kA])],
      ]);
      const unavailableDirect = directContext([
        { id: 'triple', atoms, bondTopologyStatus: 'unavailable', bondNeighbors: neighbors },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', unavailableDirect), 'triple')).toEqual(
        [kA, kB, kC].sort(),
      );

      const authoritativeDirect = directContext([
        { id: 'triple', atoms, bondTopologyStatus: 'authoritative', bondNeighbors: neighbors },
      ]);
      expect(
        keysOf(evaluateSelectionText('bymolecule name C1', authoritativeDirect), 'triple'),
      ).toEqual([kA, kB].sort());
      expect(keysOf(evaluateSelectionText('bymolecule name C3', authoritativeDirect), 'triple')).toEqual([
        kC,
      ]);
    });

    it('never calls inferCovalentBondPairs for a provided authoritative graph, but calls it for unavailable', () => {
      const { atoms } = pairFixture();
      const spy = vi.spyOn(bondsModule, 'inferCovalentBondPairs');
      try {
        const authoritative = domainContext([
          makeDomainObject('pair', atoms, { bonds: [], bondTopologyStatus: 'authoritative' }),
        ]).ctx;
        evaluateSelectionText('bymolecule name C1', authoritative);
        expect(spy).not.toHaveBeenCalled();

        const unavailable = domainContext([
          makeDomainObject('pair', atoms, { bonds: [], bondTopologyStatus: 'unavailable' }),
        ]).ctx;
        evaluateSelectionText('bymolecule name C1', unavailable);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });

    it("'inferred' provenance from parsePdbStructureFallback keeps its graph and uses local fallback only if graph is absent", () => {
      const pdb = [
        'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
        'ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 20.00           C',
        'ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00 20.00           C',
        'HETATM   14  C1  LIG A 101      10.000  10.000  10.000  1.00 30.00           C',
        'HETATM   15  O1  LIG A 101      11.200  10.000  10.000  1.00 30.00           O',
        'END',
      ].join('\n');
      const parsed = parsePdbStructureFallback(pdb, 'mini');
      expect(parsed.bondTopologyStatus).toBe('inferred');
      const { object } = createDomainObject({
        id: 'mini',
        name: 'mini',
        format: 'pdb',
        sourceText: pdb,
        info: { ...parsed },
      });
      expect(object.bondTopologyStatus).toBe('inferred');
      const { ctx } = domainContext([object]);
      const c1 = object.atoms.find((a) => a.resn === 'LIG' && a.name === 'C1')!.key;
      const o1 = object.atoms.find((a) => a.resn === 'LIG' && a.name === 'O1')!.key;
      expect(keysOf(evaluateSelectionText('bymolecule resn LIG and name C1', ctx), 'mini')).toEqual(
        [c1, o1].sort(),
      );
      expect(ctx.objects[0]!.bondNeighbors).toBeDefined();

      // 'inferred' with a provided empty graph still uses that graph (no re-inference).
      const { atoms, kA } = pairFixture('inf-empty');
      const inferredEmpty = domainContext([
        makeDomainObject('inf-empty', atoms, { bonds: [], bondTopologyStatus: 'inferred' }),
      ]).ctx;
      expect(keysOf(evaluateSelectionText('bymolecule name C1', inferredEmpty), 'inf-empty')).toEqual([
        kA,
      ]);

      // 'inferred' without any provided graph defensively falls back to local inference.
      const inferredNoGraph = directContext([
        { id: 'inf-empty', atoms, bondTopologyStatus: 'inferred' },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', inferredNoGraph), 'inf-empty')).toEqual(
        [kA, atoms[1]!.key].sort(),
      );
    });
  });

  describe('AC3 — isolated atoms are not spuriously connected', () => {
    it('keeps 3 mutually close isolated atoms disconnected under authoritative empty topology', () => {
      // Equilateral triangle with 1.40 A sides: geometric inference would link every pair.
      const a = makeAtom('iso', 'c1', 'C1', 0, 0);
      const b = makeAtom('iso', 'c2', 'C2', 1.4, 0);
      const c = makeAtom('iso', 'c3', 'C3', 0.7, Math.sqrt(1.4 * 1.4 - 0.7 * 0.7));
      const atoms = [a, b, c];

      const object = makeDomainObject('iso', atoms, {
        bonds: [],
        bondTopologyStatus: 'authoritative',
      });
      const { ctx } = domainContext([object]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'iso')).toEqual([a.key]);
      expect(keysOf(evaluateSelectionText('bymolecule name C2', ctx), 'iso')).toEqual([b.key]);
      expect(keysOf(evaluateSelectionText('bymolecule name C3', ctx), 'iso')).toEqual([c.key]);

      const direct = directContext([
        { id: 'iso', atoms, bondNeighbors: new Map(), bondTopologyStatus: 'authoritative' },
      ]);
      for (const name of ['C1', 'C2', 'C3']) {
        const target = atoms.find((atom) => atom.name === name)!;
        expect(keysOf(evaluateSelectionText(`bymolecule name ${name}`, direct), 'iso')).toEqual([
          target.key,
        ]);
      }
    });

    it('dangling-only non-empty bonds producing a size-0 Map are respected under authoritative/default status', () => {
      const { atoms, kA, kB, kC } = tripleFixture('dangling');
      const danglingBonds: AtomBond[] = [
        { a: kA, b: 'ghost:1' },
        { a: 'ghost:2', b: kC },
        { a: 'ghost:3', b: 'ghost:4' },
      ];

      for (const status of [undefined, 'authoritative'] as const) {
        const object = makeDomainObject('dangling', atoms, {
          bonds: danglingBonds,
          ...(status ? { bondTopologyStatus: status } : {}),
        });
        const { ctx } = domainContext([object]);
        expect(ctx.objects[0]!.bondNeighbors?.size).toBe(0);
        expect(ctx.objects[0]!.covalentNeighbors?.size).toBe(0);
        expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'dangling')).toEqual([kA]);
        expect(keysOf(evaluateSelectionText('bymolecule name C3', ctx), 'dangling')).toEqual([kC]);
      }

      // Direct context: size-0 Map passed as bondNeighbors.
      const directAll = directContext([
        { id: 'dangling', atoms, bondNeighbors: new Map() },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', directAll), 'dangling')).toEqual([kA]);

      // Direct context: size-0 covalentNeighbors takes precedence over a populated bondNeighbors.
      const allGraph = new Map([[kA, new Set([kB])]]);
      const directCov = directContext([
        { id: 'dangling', atoms, covalentNeighbors: new Map(), bondNeighbors: allGraph },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', directCov), 'dangling')).toEqual([kA]);

      // Same dangling bonds marked 'unavailable' do run geometric inference in bymolecule.
      const unavailable = domainContext([
        makeDomainObject('dangling', atoms, {
          bonds: danglingBonds,
          bondTopologyStatus: 'unavailable',
        }),
      ]).ctx;
      expect(keysOf(evaluateSelectionText('bymolecule name C1', unavailable), 'dangling')).toEqual(
        [kA, kB, kC].sort(),
      );
    });

    it('isolates bymolecule expansion per object even with overlapping coordinates or identical atom keys', () => {
      const a1 = makeAtom('o1', 'c1', 'C1', 0);
      const b1 = makeAtom('o1', 'c2', 'C2', 1.4);
      // Same atom key strings as o1 (keys only unique per object in SelectionSourceObject BFS scope).
      const a2 = makeAtom('o1', 'c1', 'C1', 0, 0, 0, { objectId: 'o2' });
      const b2 = makeAtom('o1', 'c2', 'C2', 1.4, 0, 0, { objectId: 'o2' });
      const obj1 = makeDomainObject('o1', [a1, b1], {
        bonds: [],
        bondTopologyStatus: 'unavailable',
      });
      const obj2 = makeDomainObject('o2', [a2, b2], {
        bonds: [],
        bondTopologyStatus: 'authoritative',
      });
      const { ctx } = domainContext([obj1, obj2]);

      const fromObj1 = evaluateSelectionText('bymolecule (o1 and name C1)', ctx);
      expect(keysOf(fromObj1, 'o1')).toEqual([a1.key, b1.key].sort());
      expect(fromObj1.has('o2')).toBe(false);

      const fromObj2 = evaluateSelectionText('bymolecule (o2 and name C1)', ctx);
      expect(keysOf(fromObj2, 'o2')).toEqual([a2.key]);
      expect(fromObj2.has('o1')).toBe(false);

      const bothSeededC1 = evaluateSelectionText('bymolecule name C1', ctx);
      expect(keysOf(bothSeededC1, 'o1')).toEqual([a1.key, b1.key].sort());
      expect(keysOf(bothSeededC1, 'o2')).toEqual([a2.key]);

      const allSeeded = evaluateSelectionText('bymolecule all', ctx);
      expect(keysOf(allSeeded, 'o1')).toEqual([a1.key, b1.key].sort());
      expect(keysOf(allSeeded, 'o2')).toEqual([a2.key, b2.key].sort());
    });
  });

  describe('AC4 — populated authoritative graph is never replaced or augmented by inferred edges', () => {
    it('4 linear carbons with only bond A-B: BFS from each seed stays strictly inside {A,B} / {C} / {D}', () => {
      const a = makeAtom('chain', 'c1', 'C1', 0);
      const b = makeAtom('chain', 'c2', 'C2', 1.4);
      const c = makeAtom('chain', 'c3', 'C3', 2.8);
      const d = makeAtom('chain', 'c4', 'C4', 4.2);
      const atoms = [a, b, c, d];
      const bonds: AtomBond[] = [{ a: a.key, b: b.key }];

      const object = makeDomainObject('chain', atoms, {
        bonds,
        bondTopologyStatus: 'authoritative',
      });
      const { ctx } = domainContext([object]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'chain')).toEqual(
        [a.key, b.key].sort(),
      );
      expect(keysOf(evaluateSelectionText('bymolecule name C3', ctx), 'chain')).toEqual([c.key]);
      expect(keysOf(evaluateSelectionText('bymolecule name C4', ctx), 'chain')).toEqual([d.key]);

      const neighbors = new Map<string, ReadonlySet<string>>([
        [a.key, new Set([b.key])],
        [b.key, new Set([a.key])],
      ]);
      const direct = directContext([
        { id: 'chain', atoms, bondNeighbors: neighbors, bondTopologyStatus: 'authoritative' },
      ]);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', direct), 'chain')).toEqual(
        [a.key, b.key].sort(),
      );
      expect(keysOf(evaluateSelectionText('bymolecule name C3', direct), 'chain')).toEqual([c.key]);
    });

    it('prefers covalentNeighbors over bondNeighbors so metal-coordination edges are not crossed', () => {
      const { atoms, kA, kB } = pairFixture('coord');
      const object = makeDomainObject('coord', atoms, {
        bonds: [{ a: kA, b: kB, kind: 'metal-coordination' }],
        bondTopologyStatus: 'authoritative',
      });
      const { ctx } = domainContext([object]);
      expect(ctx.objects[0]!.bondNeighbors?.get(kA)).toEqual(new Set([kB]));
      expect(ctx.objects[0]!.covalentNeighbors?.size).toBe(0);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'coord')).toEqual([kA]);
    });

    it('preserves graph references, set contents, bonds, and cache state across repeated evaluations', () => {
      const { atoms, kA, kB } = pairFixture('immut');
      const bonds: AtomBond[] = [{ a: kA, b: kB }];
      const bondSnapshot = bonds.map((b) => ({ ...b }));
      const object = makeDomainObject('immut', atoms, {
        bonds,
        bondTopologyStatus: 'authoritative',
      });
      const { state, ctx } = domainContext([object]);
      const src = ctx.objects[0]!;
      const bondNeighborsRef = src.bondNeighbors;
      const covNeighborsRef = src.covalentNeighbors;
      const allSnapshot = [...(src.bondNeighbors ?? new Map()).entries()].map(([k, s]) => [k, [...s]] as const);
      const covSnapshot = [...(src.covalentNeighbors ?? new Map()).entries()].map(([k, s]) => [k, [...s]] as const);

      for (let i = 0; i < 5; i++) {
        evaluateSelectionText('bymolecule name C1', ctx);
      }
      expect(src.bondNeighbors).toBe(bondNeighborsRef);
      expect(src.covalentNeighbors).toBe(covNeighborsRef);
      expect(createSelectionEvalContext(state).objects[0]!.bondNeighbors).toBe(bondNeighborsRef);
      expect([...(src.bondNeighbors ?? new Map()).entries()].map(([k, s]) => [k, [...s]])).toEqual(
        allSnapshot,
      );
      expect([...(src.covalentNeighbors ?? new Map()).entries()].map(([k, s]) => [k, [...s]])).toEqual(
        covSnapshot,
      );
      expect(object.bonds).toEqual(bondSnapshot);
      expect(object.bonds).toBe(bonds);

      // Unavailable status never writes inferred graphs back to context or bondGraphCache.
      const unavailObj = makeDomainObject('immut-unavail', atoms, {
        bonds: [],
        bondTopologyStatus: 'unavailable',
      });
      const unavailState = emptyDomain();
      unavailState.objects = [unavailObj];
      const unavailCtx = createSelectionEvalContext(unavailState);
      for (let i = 0; i < 5; i++) {
        expect(keysOf(evaluateSelectionText('bymolecule name C1', unavailCtx), 'immut-unavail')).toHaveLength(2);
        expect(unavailCtx.objects[0]!.bondNeighbors).toBeUndefined();
        expect(unavailCtx.objects[0]!.covalentNeighbors).toBeUndefined();
        expect(createSelectionEvalContext(unavailState).objects[0]!.bondNeighbors).toBeUndefined();
        expect(() => evaluateSelectionText('neighbor name C1', unavailCtx)).toThrowError(
          MISSING_BOND_MESSAGE('immut-unavail'),
        );
      }
      expect(unavailObj.bonds).toEqual([]);
    });

    it('cloneDomain and undo-style spread copies retain bondTopologyStatus', () => {
      const { atoms } = pairFixture('clone');
      const unavail = makeDomainObject('clone', atoms, {
        bonds: [],
        bondTopologyStatus: 'unavailable',
      });
      const state = emptyDomain();
      state.objects = [unavail];
      const cloned = cloneDomain(state);
      expect(cloned.objects[0]!.bondTopologyStatus).toBe('unavailable');
      const ctx = createSelectionEvalContext(cloned);
      expect(keysOf(evaluateSelectionText('bymolecule name C1', ctx), 'clone')).toEqual([
        atoms[0]!.key,
        atoms[1]!.key,
      ].sort());
      expect(keysOf(evaluateSelectionText('bymolecule name C1', directContext([
        { ...cloned.objects[0]!, atoms, bondNeighbors: undefined },
      ])), 'clone')).toHaveLength(2);
    });
  });
});
