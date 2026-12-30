import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StructureElement, Unit } from 'molstar/lib/mol-model/structure.js';
import type { Structure } from 'molstar/lib/mol-model/structure.js';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import {
  finalizeAtoms,
  selectionSize,
  type AtomRecord,
  type AtomSelection,
  type RawAtom,
} from '@/domain/atoms';
import { countSelectionResidues } from '@/selection/evaluate';
import {
  REP_KINDS,
  createDomainObject,
  emptyDomain,
  ensureColors,
  ensureMask,
  ensureRepColors,
  type DomainObject,
  type DomainState,
} from '@/domain/state';
import type { OutlinerRow, RepKind, SequenceResidueView } from '@/domain/types';
import { residueOneLetter } from '@/domain/constants';
import { deriveOutliner, deriveView, type DeriveInput } from '@/stores/derive';
import { makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Projection signature invalidation, colour-layer overpaint equivalence,
// and deriveOutliner / deriveView golden equivalence.
// ---------------------------------------------------------------------------

function makeLcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeProjObject(overrides: Partial<Record<string, any>> = {}) {
  return {
    objectId: 'obj',
    visible: true,
    masks: {
      cartoon: new Set<string>(),
      sticks: new Set<string>(),
      spheres: new Set<string>(),
      surface: new Set<string>(),
      lines: new Set<string>(),
    },
    colors: new Map<string, string>(),
    repColors: new Map<RepKind, Map<string, string>>(),
    objectColor: null,
    labels: new Map<string, string>(),
    ...overrides,
  };
}

describe('maskSignature and colorSignature (streamed / order-independent hashes)', () => {
  it('maskSignature is order-independent, distinguishes masks and respects sticks radius', () => {
    const { adapter } = makeAdapterFixture();
    const a = makeProjObject({ masks: { ...makeProjObject().masks, cartoon: new Set(['c', 'a', 'b']) } });
    const b = makeProjObject({ masks: { ...makeProjObject().masks, cartoon: new Set(['b', 'c', 'a']) } });
    const c = makeProjObject({ masks: { ...makeProjObject().masks, cartoon: new Set(['a', 'b']) } });

    expect((adapter as any).maskSignature(a, 'cartoon')).toBe((adapter as any).maskSignature(b, 'cartoon'));
    expect((adapter as any).maskSignature(a, 'cartoon')).not.toBe((adapter as any).maskSignature(c, 'cartoon'));

    const sticksObj = makeProjObject({ masks: { ...makeProjObject().masks, sticks: new Set(['a']) } });
    (adapter as any).stickRadius = 0.2;
    const s1 = (adapter as any).maskSignature(sticksObj, 'sticks');
    const c1 = (adapter as any).maskSignature(sticksObj, 'cartoon');
    (adapter as any).stickRadius = 0.35;
    expect((adapter as any).maskSignature(sticksObj, 'sticks')).not.toBe(s1);
    expect((adapter as any).maskSignature(sticksObj, 'cartoon')).toBe(c1);
  });

  it('maskSignature has no collisions across 30k distinct random masks (deterministic seed)', () => {
    const { adapter } = makeAdapterFixture();
    const rand = makeLcg(0x12345678);
    const pool = Array.from({ length: 4000 }, (_, i) => `A:${i}:ALA:CA`);
    const seen = new Set<string>();
    for (let iter = 0; iter < 30000; iter++) {
      const set = new Set<string>();
      const size = 20 + Math.floor(rand() * 100);
      for (let k = 0; k < size; k++) set.add(pool[Math.floor(rand() * pool.length)]!);
      const obj = makeProjObject({ masks: { ...makeProjObject().masks, sticks: set } });
      seen.add((adapter as any).maskSignature(obj, 'sticks'));
    }
    expect(seen.size).toBe(30000);
  });

  it('colorSignature detects in-place Map edits, key insertion order, repColors and objectColor', () => {
    const { adapter } = makeAdapterFixture();
    const colors = new Map<string, string>([
      ['A:1:ALA:CA', '#ff0000'],
      ['A:2:ALA:CB', '#00ff00'],
    ]);
    const obj = makeProjObject({ colors, objectColor: null });
    const sig0 = (adapter as any).colorSignature(obj, 'sticks');

    expect((adapter as any).colorSignature(makeProjObject({ colors: new Map(colors), objectColor: null }), 'sticks')).toBe(sig0);

    // In-place value mutation.
    colors.set('A:2:ALA:CB', '#0000ff');
    expect((adapter as any).colorSignature(obj, 'sticks')).not.toBe(sig0);
    colors.set('A:2:ALA:CB', '#00ff00');

    // Reordered insertion order must invalidate (duplicate base suffix newest-wins).
    const reordered = new Map<string, string>([...colors.entries()].reverse());
    expect((adapter as any).colorSignature(makeProjObject({ colors: reordered, objectColor: null }), 'sticks')).not.toBe(sig0);

    // repColors and objectColor.
    const repColors = new Map<RepKind, Map<string, string>>([['sticks', new Map([['A:1:ALA:CA', '#111111']])]]);
    const sigRep = (adapter as any).colorSignature(makeProjObject({ colors, repColors }), 'sticks');
    expect(sigRep).not.toBe(sig0);
    expect((adapter as any).colorSignature(makeProjObject({ colors, repColors }), 'cartoon')).toBe(sig0);

    expect((adapter as any).colorSignature(makeProjObject({ colors, objectColor: '#ffffff' }), 'sticks')).not.toBe(sig0);
    expect((adapter as any).colorSignature(makeProjObject({ colors, objectColor: '' }), 'sticks')).not.toBe(sig0);
    expect((adapter as any).colorSignature(makeProjObject({ colors, objectColor: undefined }), 'sticks')).toBe(sig0);
  });

  it('colorSignature has no collisions across 20k distinct colour configurations (deterministic seed)', () => {
    const { adapter } = makeAdapterFixture();
    const rand = makeLcg(0x87654321);
    const baseEntries = Array.from({ length: 60 }, (_, i) => [`A:${i}:ALA:CA`, '#ff0000'] as [string, string]);
    const seen = new Set<string>();
    for (let iter = 0; iter < 20000; iter++) {
      const entries = baseEntries.map<[string, string]>(([k, hex], i) =>
        rand() < 0.02 ? [k, `#${((iter + i) >>> 0).toString(16).padStart(6, '0')}`] : [k, hex],
      );
      // Unique tag key guarantees every configuration is distinct.
      entries.push([`tag:${iter}`, `#${(iter % 0xffffff).toString(16).padStart(6, '0')}`]);
      const obj = makeProjObject({ colors: new Map(entries), objectColor: iter % 2 === 0 ? '#123456' : null });
      seen.add((adapter as any).colorSignature(obj, 'cartoon'));
    }
    expect(seen.size).toBe(20000);
  });
});

describe('colorLayers / bundleForBaseKeys golden equivalence with baseline overpaint layers', () => {
  function referenceColorLayers(
    adapter: any,
    structure: Structure,
    colors: ReadonlyMap<string, string>,
    restrictKeys: ReadonlySet<string> | null,
    kind: RepKind,
    repOverrides?: ReadonlyMap<string, string>,
    objectColor?: { hex: string; keys: Iterable<string> } | null,
  ) {
    const strip = (key: string) => key.replace(/#\d+$/, '');
    if (colors.size === 0 && (!repOverrides || repOverrides.size === 0) && !objectColor) return [];
    const restrict = restrictKeys ? new Set([...restrictKeys].map(strip)) : null;
    const anchors = kind === 'cartoon' ? adapter.traceAnchorsFor(structure) : null;
    const layers: Array<{ bundle: any; color: number; clear: boolean }> = [];
    if (objectColor) {
      const keys = new Set<string>();
      for (const key of objectColor.keys) {
        const base = strip(key);
        if (restrict && !restrict.has(base)) continue;
        if (anchors && !anchors.has(base)) continue;
        keys.add(base);
      }
      const bundle = adapter.bundleForStructure(structure, keys);
      if (bundle) layers.push({ bundle, color: parseInt(objectColor.hex.slice(1), 16), clear: false });
    }
    const finalHex = new Map<string, string>();
    for (const [key, hex] of colors) {
      const base = strip(key);
      if (restrict && !restrict.has(base)) continue;
      finalHex.delete(base);
      finalHex.set(base, hex);
    }
    if (repOverrides) {
      for (const [key, hex] of repOverrides) {
        const base = strip(key);
        if (restrict && !restrict.has(base)) continue;
        finalHex.delete(base);
        finalHex.set(base, hex);
      }
    }
    const byColor = new Map<string, Set<string>>();
    for (const [base, hex] of finalHex) {
      if (anchors && !anchors.has(base)) continue;
      let set = byColor.get(hex);
      if (!set) {
        set = new Set<string>();
        byColor.set(hex, set);
      }
      set.add(base);
    }
    for (const [hex, keys] of byColor) {
      const bundle = adapter.bundleForStructure(structure, keys);
      if (!bundle) continue;
      layers.push({ bundle, color: parseInt(hex.slice(1), 16), clear: false });
    }
    return layers;
  }

  it('produces identical colour layers and bundles on 1hsg (indexed and non-indexed paths)', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('hsg', 'pdb', text);
    const structure = loaded.structure;
    const atoms = loaded.table.atoms;
    const someKeys = atoms.filter((a) => a.isPolymer).slice(0, 40).map((a) => a.key);
    const ligKeys = atoms.filter((a) => a.resn === 'MK1').map((a) => a.key);

    // Build keyIndex identically to loadObject.
    const buildIndex = () => {
      const keyIndex = new Map<string, { unit: Unit; element: number }[]>();
      for (const [unit, unitKeys] of loaded.atomsByUnit) {
        for (let i = 0; i < unitKeys.length; i++) {
          const base = unitKeys[i]!.replace(/#\d+$/, '');
          const list = keyIndex.get(base);
          if (list) list.push({ unit, element: i });
          else keyIndex.set(base, [{ unit, element: i }]);
        }
      }
      return keyIndex;
    };

    const bundleSignature = (bundle: any): string => {
      const loci = StructureElement.Bundle.toLoci(bundle, structure);
      const keys: string[] = [];
      for (const e of loci.elements as Array<{ unit: Unit; indices: any }>) {
        const unitKeys = loaded.atomsByUnit.get(e.unit)!;
        for (const idx of OrderedSet.toArray(e.indices as OrderedSet)) keys.push(unitKeys[idx]!);
      }
      return keys.sort().join('|');
    };

    for (const indexed of [true, false]) {
      const { adapter } = makeAdapterFixture();
      if (indexed) (adapter as any).structureKeyIndex.set(structure, buildIndex());
      const keyAtLocation = (structureArg: Structure, unit: Unit, elementIndex: number) => {
        const i = OrderedSet.toArray(unit.elements as OrderedSet).indexOf(elementIndex);
        return loaded.atomsByUnit.get(unit)![i]!;
      };
      (adapter as any).keyAtLocation = keyAtLocation;

      const cases: Array<{
        colors: Map<string, string>;
        restrict: Set<string> | null;
        kind: RepKind;
        repOverrides?: Map<string, string>;
        objectColor?: { hex: string; keys: Iterable<string> } | null;
      }> = [
        { colors: new Map(), restrict: null, kind: 'sticks', objectColor: { hex: '#0000ff', keys: atoms.map((a) => a.key) } },
        {
          colors: new Map([[someKeys[0]!, '#ff0000'], [someKeys[1]!, '#ff0000'], [someKeys[2]!, '#00ff00']]),
          repOverrides: new Map([[someKeys[0]!, '#00ff00'], [someKeys[3]!, '#ff0000']]),
          restrict: null,
          kind: 'sticks',
          objectColor: { hex: '#0000ff', keys: atoms.map((a) => a.key) },
        },
        // Duplicate-suffixed keys collapse to one base key with newest assignment winning.
        {
          colors: new Map([
            ['A:1:VAL:CA#2', '#aa0000'],
            ['A:1:VAL:CA', '#00aa00'],
            ['A:1:VAL:CA#3', '#0000aa'],
          ]),
          restrict: null,
          kind: 'cartoon',
          objectColor: { hex: '#111111', keys: atoms.map((a) => a.key) },
        },
        {
          colors: new Map(someKeys.map((k, i) => [k, i % 2 === 0 ? '#ff00ff' : '#ffff00'])),
          restrict: new Set(someKeys.slice(0, 15)),
          kind: 'cartoon',
          repOverrides: new Map(someKeys.slice(10, 30).map((k) => [k, '#123456'])),
        },
        {
          colors: new Map(ligKeys.map((k) => [k, '#ff8800'])),
          restrict: new Set(['nonexistent']),
          kind: 'sticks',
        },
      ];

      for (const c of cases) {
        const ref = referenceColorLayers(adapter, structure, c.colors, c.restrict, c.kind, c.repOverrides, c.objectColor);
        const got = (adapter as any).colorLayers(structure, c.colors, c.restrict, c.kind, c.repOverrides, c.objectColor);
        expect(got.map((l: any) => ({ color: l.color, clear: l.clear, keys: bundleSignature(l.bundle) }))).toEqual(
          ref.map((l) => ({ color: l.color, clear: l.clear, keys: bundleSignature(l.bundle) })),
        );
        // Never emit the same base key in two atom-color layers.
        const atomLayerKeys = got.slice(c.objectColor ? 1 : 0).flatMap((l: any) => bundleSignature(l.bundle).split('|').filter(Boolean));
        expect(new Set(atomLayerKeys).size).toBe(atomLayerKeys.length);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// deriveOutliner & deriveView reference implementations (baseline 2b1c6a0 logic)
// ---------------------------------------------------------------------------

function refToStudioObject(o: DomainObject) {
  const elementCounts = new Map<string, number>();
  for (const atom of o.atoms) {
    const elem = atom.elem.toUpperCase();
    elementCounts.set(elem, (elementCounts.get(elem) ?? 0) + 1);
  }
  const elements = [...elementCounts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([elem]) => elem);
  return {
    id: o.id,
    name: o.name,
    format: o.format,
    atomCount: o.atoms.length,
    residueCount: o.residueCount,
    chains: [...o.chains],
    ligandInstances: o.ligandInstances.map((lig) => ({ ...lig })),
    sourceUrl: o.sourceUrl,
    sourceHash: o.sourceHash,
    revision: o.revision,
    hasLigand: o.hasLigand,
    hasPlddt: o.hasPlddt,
    elements,
    superposed: Boolean(o.superpose),
  };
}

function refDominantColor(colors: ReadonlyMap<string, string> | undefined, keys: Iterable<string>) {
  if (!colors || colors.size === 0) return { color: null, mixed: false };
  const counts = new Map<string, number>();
  for (const key of keys) {
    const hex = colors.get(key);
    if (!hex) continue;
    counts.set(hex, (counts.get(hex) ?? 0) + 1);
  }
  if (counts.size === 0) return { color: null, mixed: false };
  let best = '';
  let bestN = -1;
  const sorted = [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [hex, n] of sorted) {
    if (n > bestN) {
      best = hex;
      bestN = n;
    }
  }
  return { color: best, mixed: counts.size > 1 };
}

function refRepOverridesFor(domain: DomainState, members: Iterable<[string, Iterable<string>]>) {
  const out: Partial<Record<RepKind, string[]>> = {};
  for (const [objId, keys] of members) {
    const byKind = domain.repColors.get(objId);
    if (!byKind) continue;
    for (const kind of REP_KINDS) {
      const overrides = byKind.get(kind);
      if (!overrides || overrides.size === 0) continue;
      const seen = new Set(out[kind] ?? []);
      for (const key of keys) {
        const hex = overrides.get(key);
        if (hex) seen.add(hex);
      }
      if (seen.size > 0) out[kind] = [...seen].sort().slice(0, 4);
    }
  }
  return out;
}

function refActiveRepsFor(masks: Record<RepKind, Set<string>> | undefined, keys?: ReadonlySet<string>): RepKind[] {
  if (!masks) return [];
  const out: RepKind[] = [];
  for (const kind of REP_KINDS) {
    const set = masks[kind];
    if (!set || set.size === 0) continue;
    if (!keys) {
      out.push(kind);
      continue;
    }
    for (const key of keys) {
      if (set.has(key)) {
        out.push(kind);
        break;
      }
    }
  }
  return out;
}

function refSelectionTouches(selection: AtomSelection, objectId: string): boolean {
  const set = selection.get(objectId);
  return !!set && set.size > 0;
}

function refObjectKeys(object: DomainObject): Set<string> {
  const keys = new Set<string>();
  for (const atom of object.atoms) keys.add(atom.key);
  return keys;
}

function referenceDeriveOutliner(domain: DomainState): OutlinerRow[] {
  const rows: OutlinerRow[] = [];
  const anyVisible = domain.objects.some((o) => domain.objectVisible.get(o.id) !== false);
  const allReps: RepKind[] = [];
  for (const kind of REP_KINDS) {
    let found = false;
    for (const obj of domain.objects) {
      const rec = domain.masks.get(obj.id);
      if (rec && (rec[kind]?.size ?? 0) > 0) found = true;
    }
    if (found) allReps.push(kind);
  }
  rows.push({
    id: 'all',
    kind: 'all',
    label: 'all',
    depth: 0,
    target: { kind: 'all' },
    visible: anyVisible,
    color: null,
    colorMixed: true,
    activeReps: allReps,
    repColors: refRepOverridesFor(domain, domain.objects.map((obj) => [obj.id, refObjectKeys(obj)] as [string, Iterable<string>])),
    selectionActive: false,
  });

  for (const obj of domain.objects) {
    const objMasks = domain.masks.get(obj.id);
    const objColors = domain.colors.get(obj.id);
    const visible = domain.objectVisible.get(obj.id) !== false;
    const keys = refObjectKeys(obj);
    const dom = refDominantColor(objColors, keys);
    const objectColor = domain.objectColors.get(obj.id) ?? null;
    const inherits = objectColor !== null && obj.atoms.some((atom) => !objColors?.has(atom.key));
    rows.push({
      id: `obj:${obj.id}`,
      kind: 'object',
      label: obj.name,
      depth: 0,
      target: { kind: 'object', objectId: obj.id },
      visible,
      color: dom.color ?? objectColor,
      colorMixed: dom.mixed || (inherits && dom.color !== null && dom.color !== objectColor),
      objectColor,
      activeReps: refActiveRepsFor(objMasks),
      repColors: refRepOverridesFor(domain, [[obj.id, keys]]),
      selectionActive: refSelectionTouches(domain.currentSelection, obj.id),
      atomCount: obj.atoms.length,
      residueCount: obj.residueCount,
    });
  }

  const selectedCount = selectionSize(domain.currentSelection);
  if (selectedCount > 0) {
    const selColorSet = new Set<string>();
    for (const [objId, keys] of domain.currentSelection) {
      const colors = domain.colors.get(objId);
      for (const key of keys) {
        const hex = colors?.get(key);
        if (hex) selColorSet.add(hex);
      }
    }
    rows.push({
      id: 'sele',
      kind: 'selection',
      label: '(sele)',
      depth: 0,
      target: { kind: 'current-selection' },
      visible: true,
      color: selColorSet.size > 0 ? [...selColorSet].sort()[0] : null,
      colorMixed: selColorSet.size > 1,
      activeReps: [],
      repColors: refRepOverridesFor(domain, domain.currentSelection as unknown as Array<[string, Iterable<string>]>),
      selectionActive: true,
      atomCount: selectedCount,
      residueCount: countSelectionResidues(domain.currentSelection, domain.objects),
    });
  }

  for (const sel of domain.selections) {
    let count = 0;
    for (const [, keys] of sel.members) count += keys.size;
    let color: string | null = null;
    let mixed = false;
    const seen = new Set<string>();
    for (const [objId, keys] of sel.members) {
      const colors = domain.colors.get(objId);
      if (!colors) continue;
      for (const key of keys) {
        const hex = colors.get(key);
        if (hex) seen.add(hex);
      }
    }
    if (seen.size > 0) {
      color = [...seen].sort()[0]!;
      mixed = seen.size > 1;
    }
    const reps: RepKind[] = [];
    for (const kind of REP_KINDS) {
      let found = false;
      for (const [objId, keys] of sel.members) {
        const rec = domain.masks.get(objId);
        if (!rec) continue;
        for (const key of keys) {
          if (rec[kind].has(key)) {
            found = true;
            break;
          }
        }
        if (found) break;
      }
      if (found) reps.push(kind);
    }
    rows.push({
      id: `sel:${sel.id}`,
      kind: 'named-selection',
      label: sel.name,
      depth: 0,
      target: { kind: 'named-selection', selectionId: sel.id },
      visible: true,
      color,
      colorMixed: mixed,
      activeReps: reps,
      repColors: refRepOverridesFor(domain, sel.members as unknown as Array<[string, Iterable<string>]>),
      selectionActive: false,
      atomCount: count,
      residueCount: countSelectionResidues(sel.members, domain.objects),
      expression: sel.expression,
      highlighted: sel.highlightEnabled,
    });
  }
  return rows;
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

function makeDomainObject(id: string, specs: Array<{ chain: string; resSeq: number; resn: string; name: string; elem: string; isPolymer?: boolean; isSolvent?: boolean }>): DomainObject {
  const raw: RawAtom[] = specs.map((s, i) => ({
    id: i + 1,
    chain: s.chain,
    resSeq: s.resSeq,
    insCode: '',
    resn: s.resn,
    name: s.name,
    altloc: '',
    elem: s.elem,
    x: i * 3.8,
    y: 0,
    z: 0,
    isPolymer: s.isPolymer ?? true,
    isSolvent: s.isSolvent ?? false,
    bfactor: 20,
    occupancy: 1,
    ss: '',
  }));
  const text = 'END\n';
  const { object } = createDomainObject({
    id,
    name: id,
    format: 'pdb',
    sourceText: text,
    info: {
      table: { atoms: [], byKey: new Map(), chains: [], residueCount: 0, bonds: [] },
      warnings: [],
      hasLigand: false,
      hasPlddt: false,
    },
  });
  const table = finalizeAtoms(id, raw, []);
  return {
    ...object,
    atoms: table.atoms,
    byKey: table.byKey,
    bonds: table.bonds,
    chains: table.chains,
    residueCount: table.residueCount,
  };
}

describe('deriveOutliner and deriveView equivalence with baseline', () => {
  it('handles solvent-only chains, empty chains, multi-chain selections, and overrides across 30 randomized domains', () => {
    const rand = makeLcg(42);
    const hexes = ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff', '#123456'];
    const pickHex = () => hexes[Math.floor(rand() * hexes.length)]!;
    const resns = ['ALA', 'GLY', 'PHE', 'HOH', 'HEM'];

    for (let trial = 0; trial < 30; trial++) {
      const objects: DomainObject[] = [];
      for (let oi = 0; oi < 3; oi++) {
        const id = `obj${oi}`;
        const specs: Array<{ chain: string; resSeq: number; resn: string; name: string; elem: string; isPolymer?: boolean; isSolvent?: boolean }> = [];
        const chainDefs = [
          { chain: 'A', nRes: 3 + Math.floor(rand() * 5) },
          { chain: 'B', nRes: Math.floor(rand() * 4) },
          { chain: 'W', nRes: 2 },
          { chain: 'L', nRes: 1 },
        ];
        for (const cd of chainDefs) {
          for (let r = 1; r <= cd.nRes; r++) {
            const resn = cd.chain === 'W' ? 'HOH' : cd.chain === 'L' ? 'HEM' : resns[Math.floor(rand() * 3)]!;
            const isSolvent = resn === 'HOH';
            const isPolymer = cd.chain !== 'L' && !isSolvent;
            for (const name of ['N', 'CA', 'C', 'O']) {
              specs.push({
                chain: cd.chain,
                resSeq: r,
                resn,
                name,
                elem: name === 'N' ? 'N' : name === 'O' ? 'O' : 'C',
                isPolymer,
                isSolvent,
              });
            }
          }
        }
        const obj = makeDomainObject(id, specs);
        // Add an empty chain 'E' to obj.chains that has no atoms at all.
        obj.chains = [...obj.chains, 'E'];
        objects.push(obj);
      }

      const domain: DomainState = { ...emptyDomain(), objects };
      for (const obj of objects) {
        domain.objectVisible.set(obj.id, rand() > 0.2);
        const mask = ensureMask(domain, obj.id);
        const colors = ensureColors(domain, obj.id);
        const ovCartoon = ensureRepColors(domain, obj.id, 'cartoon');
        const ovSticks = ensureRepColors(domain, obj.id, 'sticks');
        for (const atom of obj.atoms) {
          if (rand() < 0.3) mask.cartoon.add(atom.key);
          if (rand() < 0.2) mask.sticks.add(atom.key);
          if (rand() < 0.25) colors.set(atom.key, pickHex());
          if (rand() < 0.08) ovCartoon.set(atom.key, pickHex());
          if (rand() < 0.08) ovSticks.set(atom.key, pickHex());
        }
        // Extra color entries for keys outside this object (test subset path).
        colors.set('OUTSIDE:1:ALA:CA', '#abcdef');
        if (rand() < 0.7) domain.objectColors.set(obj.id, pickHex());
        domain.currentSelection.set(
          obj.id,
          new Set(obj.atoms.filter(() => rand() < 0.15).map((a) => a.key)),
        );
      }
      domain.selections.push({
        id: 'sel1',
        name: 'mysel',
        expression: 'chain A',
        source: 'command',
        highlightEnabled: true,
        members: new Map(objects.map((o) => [o.id, new Set(o.atoms.slice(0, 5).map((a) => a.key))])),
      } as unknown as DomainState['selections'][number]);

      const hover: AtomSelection = new Map(objects.map((o) => [o.id, new Set(o.atoms.slice(0, 3).map((a) => a.key))]));

      expect(deriveOutliner(domain)).toEqual(referenceDeriveOutliner(domain));
      const view = deriveView(makeDeriveInput(domain, hover));
      const ref = referenceChainsAndSequences(domain, hover);
      expect(view.objects).toEqual(objects.map(refToStudioObject));
      expect(view.chains).toEqual(ref.chains);
      expect(view.sequences).toEqual(ref.sequences);
    }
  });

  it('matches deriveView sequence hovered flags directly against baseline loop on a real fixture', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('u', 'pdb', text);
    const { object } = createDomainObject({
      id: 'u',
      name: 'u',
      format: 'pdb',
      sourceText: text,
      info: {
        table: loaded.table,
        warnings: [],
        hasLigand: false,
        hasPlddt: false,
      },
    });
    const domain: DomainState = { ...emptyDomain(), objects: [object] };
    domain.currentSelection = new Map([['u', new Set(object.atoms.slice(0, 30).map((a) => a.key))]]);
    const hover: AtomSelection = new Map([['u', new Set(object.atoms.slice(20, 50).map((a) => a.key))]]);
    const view = deriveView(makeDeriveInput(domain, hover));

    // Direct baseline nested-loop implementation.
    const refChains: typeof view.chains = [];
    const refSeqs: typeof view.sequences = [];
    for (const obj of domain.objects) {
      const sel = domain.currentSelection.get(obj.id);
      const hovered = hover.get(obj.id);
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
          residueMaps.get(atom.chain)!.set(atom.residueKey, entry);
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
        if (atomCount > 0) refChains.push({ objectId: obj.id, chain, atomCount, selectedAtomCount });
        const residues = residueMaps.get(chain);
        if (residues && residues.size > 0) refSeqs.push({ objectId: obj.id, chain, residues: [...residues.values()] });
      }
    }
    expect(view.chains).toEqual(refChains);
    expect(view.sequences).toEqual(refSeqs);
    expect(view.objects).toEqual([refToStudioObject(object)]);
  });

  it('refreshes objectKeys and elements caches on copy-on-write atoms replacement and isolates returned elements array', () => {
    const obj = makeDomainObject('cow', [
      { chain: 'A', resSeq: 1, resn: 'ALA', name: 'CA', elem: 'C' },
      { chain: 'A', resSeq: 1, resn: 'ALA', name: 'CB', elem: 'C' },
    ]);
    const domain: DomainState = { ...emptyDomain(), objects: [obj] };
    domain.objectColors.set('cow', '#00ff00');
    const futureKey = `${obj.atoms[0]!.chain}:1:ALA:S1`;
    ensureColors(domain, 'cow').set(futureKey, '#ff0000');

    const rowsBefore = deriveOutliner(domain);
    expect(rowsBefore.find((r) => r.id === 'obj:cow')!.color).toBe('#00ff00');
    expect(deriveView(makeDeriveInput(domain)).objects[0]!.elements).toEqual(['C']);

    // Copy-on-write replacement of obj.atoms with a sulfur atom carrying futureKey.
    const sAtom: AtomRecord = {
      ...obj.atoms[0]!,
      key: futureKey,
      name: 'S1',
      elem: 'S',
    };
    obj.atoms = [...obj.atoms, sAtom];
    obj.byKey = new Map([...obj.byKey, [futureKey, sAtom]]);
    obj.atoms[0] = { ...obj.atoms[0]! };

    const rowsAfter = deriveOutliner(domain);
    expect(rowsAfter.find((r) => r.id === 'obj:cow')!.color).toBe('#ff0000');
    const view = deriveView(makeDeriveInput(domain));
    expect(view.objects[0]!.elements).toEqual(['C', 'S']);

    // Mutating returned elements array must not corrupt cached elements.
    view.objects[0]!.elements.push('BOGUS');
    expect(deriveView(makeDeriveInput(domain)).objects[0]!.elements).toEqual(['C', 'S']);
  });
});
