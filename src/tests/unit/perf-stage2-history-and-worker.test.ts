import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StructureElement, type Structure, type Unit } from 'molstar/lib/mol-model/structure.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { emptySurfaceColoring, type SurfaceColoringState } from '@/domain/surfaceColoring';
import { cloneSelection, type AtomSelection } from '@/domain/atoms';
import {
  REP_KINDS,
  cloneDomain,
  emptyDomain,
  estimateDomainSnapshotBytes,
  ensureColors,
  ensureMask,
  ensureRepColors,
  type DomainState,
} from '@/domain/state';
import type { RepKind } from '@/domain/types';
import { computeHeadlessInteractions, loadHeadlessStructure } from '@/engine/molstarCore';
import {
  createHeadlessWorkerTaskRunner,
  toHeadlessCachedStructure,
  type HeadlessWorkerTaskRunner,
} from '@/engine/headlessWorkerTasks';
import type { HeadlessSourceSpec, HeadlessWorkerResponse } from '@/engine/headlessComputeProtocol';
import { fieldRepository } from '@/graphics/fields/fieldRepository';
import { HISTORY_BYTE_BUDGET, StudioSession } from '@/stores/session';
import { makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Stage 2: cloneDomain / history byte budget / field ownership on eviction /
// narrowed worker cache / Overpaint JS allocation path equivalence.
// ---------------------------------------------------------------------------

function canon(v: unknown): unknown {
  if (v instanceof Map) {
    return [...v.entries()]
      .map(([k, val]) => [canon(k), canon(val)] as [unknown, unknown])
      .sort((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0])));
  }
  if (v instanceof Set) {
    return [...v.values()].map(canon).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) out[k] = canon(val);
    }
    return out;
  }
  return v;
}

function selectionByteTotal(stacks: Array<Array<{ domain: DomainState }>>): number {
  let total = 0;
  for (const stack of stacks) for (const e of stack) total += estimateDomainSnapshotBytes(e.domain);
  return total;
}

function makeSelection(marker: number, size: number, objectId = 'obj'): AtomSelection {
  const set = new Set<string>();
  for (let i = 0; i < size; i++) set.add(`s${marker}:${i}`);
  return new Map([[objectId, set]]);
}

function markerOf(domain: DomainState): string {
  for (const keys of domain.currentSelection.values()) {
    const first = keys.values().next().value;
    if (first) return first.split(':')[0]!;
  }
  return 'empty';
}

function mlpLayerColoring(fieldKey: string): SurfaceColoringState {
  return {
    kind: 'layers',
    activeLayerId: 'l1',
    layers: {
      l1: {
        kind: 'hydrophobicity',
        layerId: 'l1',
        visible: true,
        mode: 'independent',
        scaleId: 'mlp',
        paletteId: 'lipophilicity',
        domain: [-3, 3],
        objectIds: ['prot'],
        target: 'all',
        targetKeys: { prot: ['A:1:ALA:CA'] },
        surfaceType: 'molecular-surface',
        probeRadius: 1.4,
        opacity: 1,
        fieldKey,
      },
    },
  };
}

afterEach(() => {
  fieldRepository.resetForTests();
});

describe('cloneDomain loop-based copies and estimateDomainSnapshotBytes', () => {
  it('deep-copies mutable maps/sets identically to baseline while sharing COW atom tables', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('u', 'pdb', text);
    const { createDomainObject } = await import('@/domain/state');
    const { object } = createDomainObject({
      id: 'u',
      name: 'u',
      format: 'pdb',
      sourceText: text,
      info: { table: loaded.table, warnings: [], hasLigand: false, hasPlddt: false },
    });
    const s: DomainState = { ...emptyDomain(), objects: [object] };
    const m1 = ensureMask(s, 'u');
    m1.cartoon = new Set(loaded.table.atoms.slice(0, 120).map((a) => a.key));
    m1.sticks = new Set(loaded.table.atoms.slice(40, 80).map((a) => a.key));
    ensureColors(s, 'u').set(loaded.table.atoms[0]!.key, '#ff0000');
    ensureRepColors(s, 'u', 'cartoon').set(loaded.table.atoms[1]!.key, '#00ff00');
    s.labels.set('u', new Map([[loaded.table.atoms[2]!.key, 'label']]));
    s.currentSelection = cloneSelection(new Map([['u', new Set(loaded.table.atoms.slice(10, 30).map((a) => a.key))]]));
    s.selections.push({
      id: 'sel1',
      name: 'named',
      expression: 'chain A',
      source: 'command',
      highlightEnabled: true,
      members: cloneSelection(s.currentSelection),
    } as unknown as DomainState['selections'][number]);

    const snapshotCanon = JSON.stringify(canon(s));
    const c = cloneDomain(s);

    // Reference baseline expressions for the rewritten containers.
    const refMasks = new Map(
      [...s.masks].map(([id, rec]) => [
        id,
        Object.fromEntries(REP_KINDS.map((kind) => [kind, new Set(rec[kind] ?? [])])) as Record<RepKind, Set<string>>,
      ]),
    );
    expect(c.masks).toEqual(refMasks);
    expect(c.colors).toEqual(new Map([...s.colors].map(([id, map]) => [id, new Map(map)])));
    expect(JSON.stringify(canon(c))).toBe(snapshotCanon);

    // COW sharing of heavy arrays preserved.
    expect(c.objects[0]!.atoms).toBe(s.objects[0]!.atoms);
    expect(c.objects[0]!.byKey).toBe(s.objects[0]!.byKey);
    expect(c.objects[0]!.bonds).toBe(s.objects[0]!.bonds);

    // Deep-copy isolation of inner containers.
    expect(c.masks.get('u')!.cartoon).not.toBe(s.masks.get('u')!.cartoon);
    expect(c.colors.get('u')).not.toBe(s.colors.get('u'));
    c.masks.get('u')!.cartoon.clear();
    c.colors.get('u')!.set('other', '#000000');
    c.repColors.get('u')!.get('cartoon')!.clear();
    c.labels.get('u')!.set('other', 'x');
    c.currentSelection.get('u')!.clear();
    expect(JSON.stringify(canon(s))).toBe(snapshotCanon);

    // Estimate ignores COW-shared atom array size, scales with Set membership.
    const beforeBytes = estimateDomainSnapshotBytes(s);
    const doubled = { ...s.objects[0]!, atoms: [...s.objects[0]!.atoms, ...s.objects[0]!.atoms] };
    const s2 = { ...s, objects: [doubled] };
    expect(estimateDomainSnapshotBytes(s2)).toBe(beforeBytes);
    s2.currentSelection = makeSelection(1, 10000, 'u');
    expect(estimateDomainSnapshotBytes(s2)).toBeGreaterThan(beforeBytes + 400000);
  });
});

describe('StudioSession undo/redo byte budget, count limit, and field ownership', () => {
  async function makeLoadedSession(budget?: number): Promise<StudioSession> {
    const s = new StudioSession(budget === undefined ? {} : { historyByteBudget: budget });
    const r = await s.openPdbText(
      [
        'ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N',
        'ATOM      2  CA  ALA A   1       1.500   0.000   0.000  1.00 20.00           C',
        'ATOM      3  C   ALA A   1       2.500   1.200   0.000  1.00 20.00           C',
        'ATOM      4  O   ALA A   1       3.500   1.000   0.400  1.00 20.00           O',
        'END',
        '',
      ].join('\n'),
      'prot',
    );
    expect(r.status).toBe('ok');
    (s as unknown as { undoStack: unknown[]; redoStack: unknown[] }).undoStack = [];
    (s as unknown as { undoStack: unknown[]; redoStack: unknown[] }).redoStack = [];
    return s;
  }

  it('still enforces the 100-entry count cap when byte budget is generous', async () => {
    const s = await makeLoadedSession(HISTORY_BYTE_BUDGET);
    for (let i = 1; i <= 125; i++) {
      const sel = makeSelection(i, 3);
      (s as any).runDomainMutation((work: DomainState) => {
        work.currentSelection = sel;
        return true;
      }, true);
    }
    const undoStack = (s as any).undoStack as Array<{ domain: DomainState }>;
    expect(undoStack).toHaveLength(100);
    expect(undoStack[0]!.domain.currentSelection).toEqual(makeSelection(25, 3));
    expect(s.getView().canUndo).toBe(true);
  });

  it('evicts oldest snapshots by byte budget, keeps newest entry on tiny budget, and preserves exact undo/redo', async () => {
    const size = 4000; // ~192 KB per snapshot estimate at 48 B/key.
    const probe = emptyDomain();
    probe.currentSelection = makeSelection(0, size);
    const perEntry = estimateDomainSnapshotBytes(probe);
    const budget = Math.floor(perEntry * 4.5);

    const s = await makeLoadedSession(budget);
    for (let i = 1; i <= 12; i++) {
      const sel = makeSelection(i, size);
      (s as any).runDomainMutation((work: DomainState) => {
        work.currentSelection = sel;
        return true;
      }, true);
    }

    let undoStack = (s as any).undoStack as Array<{ domain: DomainState }>;
    let redoStack = (s as any).redoStack as Array<{ domain: DomainState }>;
    expect(undoStack).toHaveLength(4);
    expect(undoStack.map((e) => markerOf(e.domain))).toEqual(['s8', 's9', 's10', 's11']);
    expect(markerOf((s as any).domain)).toBe('s12');
    expect(selectionByteTotal([undoStack, redoStack])).toBeLessThanOrEqual(budget);

    await s.undo();
    expect(markerOf((s as any).domain)).toBe('s11');
    await s.undo();
    expect(markerOf((s as any).domain)).toBe('s10');
    await s.redo();
    expect(markerOf((s as any).domain)).toBe('s11');

    undoStack = (s as any).undoStack;
    redoStack = (s as any).redoStack;
    expect(selectionByteTotal([undoStack, redoStack])).toBeLessThanOrEqual(budget);

    // Tiny budget below one snapshot's size: always retains the newest single entry.
    const tiny = await makeLoadedSession(1);
    for (let i = 1; i <= 5; i++) {
      const sel = makeSelection(i, size);
      (tiny as any).runDomainMutation((work: DomainState) => {
        work.currentSelection = sel;
        return true;
      }, true);
    }
    expect((tiny as any).undoStack).toHaveLength(1);
    expect(tiny.getView().canUndo).toBe(true);
    await tiny.undo();
    expect(markerOf((tiny as any).domain)).toBe('s4');
  });

  it('releases history:<token> FieldRepository references when byte budget evicts snapshots', async () => {
    const fieldKey = 'mlp:history-budget-eviction-test';
    fieldRepository.register({
      kind: 'mlp',
      field: { origin: [0, 0, 0], spacing: 1, dimensions: [2, 2, 2], values: new Float32Array(8) } as any,
      fieldKey,
      persist: false,
    });
    const sc = mlpLayerColoring(fieldKey);
    // Sanity: normalized layer preserves fieldKey.
    const s = await makeLoadedSession(1_100_000); // ~5 snapshots of 5000 keys (~240 KB each).
    const size = 5000;

    // Active domain gains the surface coloring; subsequent snapshots retain it in `before`.
    (s as any).runDomainMutation((work: DomainState) => {
      work.surfaceColoring = sc;
      work.currentSelection = makeSelection(0, size);
      return true;
    }, true);
    for (let i = 1; i <= 3; i++) {
      const sel = makeSelection(i, size);
      (s as any).runDomainMutation((work: DomainState) => {
        work.currentSelection = sel;
        return true;
      }, true);
    }

    const historyOwnersBefore = fieldRepository.getOwners(fieldKey).filter((o) => o.startsWith('history:'));
    expect(historyOwnersBefore.length).toBeGreaterThan(0);
    for (const owner of historyOwnersBefore) expect(fieldRepository.isHeldBy(fieldKey, owner)).toBe(true);

    // Clear surface coloring from active domain without pushing an undo entry, then
    // push enough non-field snapshots to byte-evict every field-referencing snapshot.
    (s as any).runDomainMutation((work: DomainState) => {
      work.surfaceColoring = emptySurfaceColoring();
      return true;
    }, false);

    for (let i = 4; i <= 30; i++) {
      const sel = makeSelection(i, size);
      (s as any).runDomainMutation((work: DomainState) => {
        work.currentSelection = sel;
        return true;
      }, true);
    }

    const remainingHistoryOwners = fieldRepository.getOwners(fieldKey).filter((o) => o.startsWith('history:'));
    expect(remainingHistoryOwners).toEqual([]);
    for (const owner of historyOwnersBefore) {
      expect(fieldRepository.isHeldBy(fieldKey, owner)).toBe(false);
    }
    // Snapshots without fields are still undoable after eviction.
    expect((s as any).undoStack.length).toBeGreaterThanOrEqual(1);
    await s.undo();
    expect((s as any).undoStack.length).toBeGreaterThanOrEqual(0);
    await s.newProject();
  });
});

describe('Narrowed worker cache entries and runner NCI equivalence', () => {
  let nextId = 1;

  function send(runner: HeadlessWorkerTaskRunner, req: any): Promise<HeadlessWorkerResponse> {
    const id = nextId++;
    return new Promise((resolve) => runner.handle({ ...req, id }, resolve));
  }

  it('toHeadlessCachedStructure strips raw arrays and preserves NCI results exactly', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const cached = toHeadlessCachedStructure(loaded);
    expect('rawAtoms' in cached).toBe(false);
    expect('bonds' in cached).toBe(false);
    expect('unitRanges' in cached).toBe(false);
    expect(cached.structure).toBe(loaded.structure);
    expect(cached.table).toBe(loaded.table);
    expect(cached.posByKey).toBe(loaded.posByKey);
    expect(cached.valenceHints).toBe(loaded.valenceHints);

    const ligandKeys = [...loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key)];
    const ligandMap = new Map([['hsg', new Set(ligandKeys)]]);
    const full = await computeHeadlessInteractions(new Map([['hsg', loaded]]), ligandMap, 4.5);
    const narrowed = await computeHeadlessInteractions(new Map([['hsg', cached]]), ligandMap, 4.5);
    expect(full.length).toBeGreaterThan(0);
    expect(narrowed).toEqual(full);
    expect(JSON.stringify(narrowed)).toBe(JSON.stringify(full));
  });

  it('worker task runner returns identical NCI on cold and warm cache hits and full table on includeTable', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const ligandKeys = loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key);
    const source: HeadlessSourceSpec = {
      objectId: 'hsg',
      format: 'pdb',
      sourceText: text,
      signature: 'sig-hsg-stage2',
    };
    const direct = await computeHeadlessInteractions(
      new Map([['hsg', loaded]]),
      new Map([['hsg', new Set(ligandKeys)]]),
      4.5,
    );

    const runner = createHeadlessWorkerTaskRunner({ maxCacheEntries: 4, maxCacheBytes: 512 * 1024 * 1024 });
    const l1 = await send(runner, { type: 'headless-load', source, includeTable: false });
    expect(l1).toMatchObject({ ok: true, kind: 'load' });
    expect(l1.ok && l1.kind === 'load' ? l1.result.table : 'present').toBeUndefined();

    const i1 = await send(runner, {
      type: 'headless-interactions',
      sources: [source],
      ligand: [['hsg', ligandKeys]],
      cutoff: 4.5,
    });
    expect(i1.ok && i1.kind === 'interactions' ? i1.result.interactions : null).toEqual(direct);

    // Warm cache hit + includeTable request still returns the full AtomTable.
    const l2 = await send(runner, { type: 'headless-load', source, includeTable: true });
    expect(l2.ok && l2.kind === 'load' ? l2.result.table?.atoms.length : 0).toBe(loaded.table.atoms.length);
    const i2 = await send(runner, {
      type: 'headless-interactions',
      sources: [source],
      ligand: [['hsg', ligandKeys]],
      cutoff: 4.5,
    });
    expect(i2.ok && i2.kind === 'interactions' ? JSON.stringify(i2.result.interactions) : '').toBe(JSON.stringify(direct));
    expect(runner.cachedObjectIds()).toEqual(['hsg']);
  });
});

describe('Overpaint bundle / sortIndices optimization equivalence', () => {
  it('bundleForBaseKeys and lociForStructure produce identical bundles for shuffled and pre-sorted keys', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('u', 'pdb', text);
    const structure = loaded.structure;
    const { adapter } = makeAdapterFixture();
    const keyIndex = new Map<string, { unit: Unit; element: number }[]>();
    for (const [unit, unitKeys] of loaded.atomsByUnit) {
      for (let i = 0; i < unitKeys.length; i++) {
        const base = unitKeys[i]!.replace(/#\d+$/, '');
        const list = keyIndex.get(base);
        if (list) list.push({ unit, element: i });
        else keyIndex.set(base, [{ unit, element: i }]);
      }
    }
    (adapter as any).structureKeyIndex.set(structure, keyIndex);

    const bundleKeys = (bundle: any): string[] => {
      const loci = StructureElement.Bundle.toLoci(bundle as any, structure as Structure);
      const keys: string[] = [];
      for (const e of loci.elements as Array<{ unit: Unit; indices: any }>) {
        const unitKeys = loaded.atomsByUnit.get(e.unit)!;
        for (const idx of OrderedSet.toArray(e.indices as OrderedSet)) keys.push(unitKeys[idx]!);
      }
      return keys.sort();
    };

    const sample = loaded.table.atoms.filter((_, i) => i % 5 === 0).map((a) => a.key);
    const shuffled = [...sample].reverse();
    // colorLayers strips #suffix via stripDuplicateSuffix before looking up base keys.
    const restrictBig = new Set(shuffled.map((k) => `${k}#2`));

    const bSorted = bundleKeys((adapter as any).bundleForBaseKeys(structure, [...sample].sort()));
    const bShuffled = bundleKeys((adapter as any).bundleForBaseKeys(structure, shuffled));
    expect(bShuffled).toEqual(bSorted);

    const layersA = (adapter as any).colorLayers(
      structure,
      new Map(sample.map((k) => [k, '#112233'])),
      restrictBig,
      'cartoon' as RepKind,
    );
    const layersB = (adapter as any).colorLayers(
      structure,
      new Map(sample.map((k) => [k, '#112233'])),
      new Set(shuffled),
      'cartoon' as RepKind,
    );
    expect(layersA.map((l: any) => bundleKeys(l.bundle))).toEqual(layersB.map((l: any) => bundleKeys(l.bundle)));
  });
});
