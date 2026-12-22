import { beforeEach, describe, expect, it } from 'vitest';
import { OrderedSet } from 'molstar/lib/mol-data/int.js';
import { setCanvasModule } from 'molstar/lib/mol-geo/geometry/text/font-atlas.js';
import {
  InteractionFlag,
  InteractionType,
  interactionTypeLabel,
} from 'molstar/lib/mol-model-props/computed/interactions/common.js';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import type { AnnotationText } from '@/engine/annotations';
import { getInteractionTypes, resetInteractionTypes } from '@/app/interactionTypes';
import { interactionColor } from '@/app/interactionColors';
import type { AtomRecord } from '@/domain/atoms';
import { addRecord, makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Distance labels for the contacts Mol*'s NATIVE focus representation draws
// (Representation.FocusLoci → StructureFocusRepresentation), and the legend
// types published for them.
// ---------------------------------------------------------------------------

// `buildTextShape` builds real text geometry, which needs a canvas in Node.
// Glyph metrics are irrelevant here: the labels are asserted from the shape's
// source data, not from the rasterized atlas.
setCanvasModule({
  createCanvas: () => ({
    getContext: () => ({
      font: '',
      fillStyle: '',
      textBaseline: '',
      measureText: (text: string) => ({ width: text.length * 8 }),
      clearRect: () => {},
      fillText: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4),
      }),
    }),
  }),
} as any);

interface Applied {
  parent: string;
  transformer: any;
  params: any;
  ref?: string;
}

/** Minimal rxjs subject stand-in for `managers.structure.focus.behaviors.current`. */
class FakeFocusSubject {
  private subs = new Set<(entry: any) => void>();
  subscribe(next: (entry: any) => void): { unsubscribe(): void } {
    this.subs.add(next);
    return {
      unsubscribe: () => {
        this.subs.delete(next);
      },
    };
  }
  next(entry: any): void {
    for (const sub of [...this.subs]) sub(entry);
  }
  get size(): number {
    return this.subs.size;
  }
}

function recordingBuilder(plugin: any, applied: Applied[], deleted: string[]): void {
  plugin.state.data.build = () => {
    const b: any = {
      to: (parent: string) => ({
        apply: (transformer: any, params: any, options?: { ref?: string }) => {
          applied.push({ parent, transformer, params, ref: options?.ref });
          return b;
        },
      }),
      delete: (ref: string) => {
        deleted.push(ref);
        return b;
      },
      commit: async () => undefined,
    };
    return b;
  };
}

function atom(
  key: string,
  x: number,
  y: number,
  z: number,
  patch: Partial<AtomRecord> = {},
): AtomRecord {
  return {
    key,
    chain: 'A',
    resi: '1',
    resn: 'GLY',
    name: 'CA',
    x,
    y,
    z,
    residueKey: 'A|1',
    isPolymer: true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: false,
    ...patch,
  } as unknown as AtomRecord;
}

const UNIT_A = { id: 1 } as any;
const UNIT_B = { id: 2 } as any;

const ATOMS_A = [
  atom('A:1:GLY:CA', 0, 0, 0),
  atom('A:1:GLY:CB', 1, 0, 0, { name: 'CB' }),
  atom('A:2:GLY:CA', 10, 0, 0, { resi: '2', residueKey: 'A|2' }),
];
const ATOMS_B = [
  atom('B:1:MK1:C1', 0, 3, 0, { chain: 'B', resn: 'MK1', name: 'C1', isPolymer: false, isOrganic: true }),
  atom('B:1:MK1:O1', 0, 4, 0, { chain: 'B', resn: 'MK1', name: 'O1', isPolymer: false, isOrganic: true }),
];

/** One feature per atom of the unit, so feature index === atom index. */
function unitFeatures(count: number): { count: number; members: number[]; offsets: number[] } {
  return {
    count,
    members: Array.from({ length: count }, (_, i) => i),
    offsets: Array.from({ length: count + 1 }, (_, i) => i),
  };
}

interface Fixture {
  adapter: MolstarAdapter;
  plugin: any;
  focus: FakeFocusSubject;
  applied: Applied[];
  deleted: string[];
  runTaskCalls: number;
}

/**
 * Adapter with two units, a focus entry source and a stubbed NCI computation
 * (`plugin.runTask` never runs Mol*'s real contact providers).
 */
function makeFixture(interactions: unknown, projection?: unknown): Fixture {
  const { adapter, plugin, deleted } = makeAdapterFixture();
  const applied: Applied[] = [];
  recordingBuilder(plugin, applied, deleted);
  const focus = new FakeFocusSubject();
  plugin.managers.structure.focus.behaviors = { current: focus };
  const structure: any = {
    units: [UNIT_A, UNIT_B],
    currentPropertyData: {},
    customPropertyDescriptors: { reference: () => {}, add: () => {}, assets: () => {} },
  };
  addRecord(adapter, 'obj', [...ATOMS_A, ...ATOMS_B], {
    structure,
    atomsByUnit: new Map<any, string[]>([
      [UNIT_A, ATOMS_A.map((a) => a.key)],
      [UNIT_B, ATOMS_B.map((a) => a.key)],
    ]),
  });
  const fixture: Fixture = { adapter, plugin, focus, applied, deleted, runTaskCalls: 0 };
  plugin.runTask = async () => {
    fixture.runTaskCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 0));
    return interactions;
  };
  if (projection) (adapter as any).latestProjection = projection;
  (adapter as any).subscribeFocusLabels();
  return fixture;
}

/** Focus entry covering the clicked residue (atoms 0 and 1 of unit A). */
function focusEntry(indices: number[] = [0, 1], unit: any = UNIT_A): { loci: unknown } {
  return {
    loci: {
      kind: 'element-loci',
      elements: [{ unit, indices: OrderedSet.ofSortedArray(indices) }],
    },
  };
}

function labelEntries(applied: Applied[]): AnnotationText[] {
  const node = applied.find((a) => a.ref === 'ms/anno/focus/text/shape');
  expect(node).toBeTruthy();
  return node!.params.shape.sourceData as AnnotationText[];
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  resetInteractionTypes();
});

describe('native focus interaction labels', () => {
  it('labels every contact the native focus draws and publishes its types', async () => {
    const interactions = {
      unitsFeatures: new Map([
        [1, unitFeatures(3)],
        [2, unitFeatures(2)],
      ]),
      unitsContacts: new Map([
        // A filtered intra-unit contact must never be labeled.
        [1, { a: [0], b: [1], edgeProps: { type: [InteractionType.HydrogenBond], flag: [InteractionFlag.Filtered] } }],
        [2, { a: [], b: [], edgeProps: { type: [], flag: [] } }],
      ]),
      contacts: {
        edges: [
          // Focused CA … ligand C1 (3.00 Å).
          { unitA: 1, indexA: 0, unitB: 2, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
          // Same contact seen from the other end: must dedupe.
          { unitA: 2, indexA: 0, unitB: 1, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
          // Focused CB … ligand O1.
          { unitA: 1, indexA: 1, unitB: 2, indexB: 1, props: { type: InteractionType.PiStacking, flag: 0 } },
          // Far-away residue A:2 … ligand: touches nothing in the focus.
          { unitA: 1, indexA: 2, unitB: 2, indexB: 0, props: { type: InteractionType.Ionic, flag: 0 } },
        ],
      },
    };
    const fixture = makeFixture(interactions);
    fixture.focus.next(focusEntry());
    await settle();

    expect(fixture.runTaskCalls).toBe(1);
    const entries = labelEntries(fixture.applied);
    expect(entries).toHaveLength(2);

    // Sorted by distance; two decimals at the contact midpoint (no unit on the line).
    expect(entries[0]).toMatchObject({
      text: '3.00',
      x: 0,
      y: 1.5,
      z: 0,
      color: interactionColor(interactionTypeLabel(InteractionType.HydrogenBond)),
    });
    expect(entries[0]!.color).toBe('#2b83ba');
    expect(entries[1]).toMatchObject({
      text: '4.12',
      x: 0.5,
      y: 2,
      z: 0,
      color: interactionColor(interactionTypeLabel(InteractionType.PiStacking)),
    });

    // The text shape hangs under the focused structure cell.
    const provider = fixture.applied.find((a) => a.ref === 'ms/anno/focus/text/shape')!;
    expect(provider.parent).toBe('ms/root/obj');

    // The legend reads the drawn types (Mol*'s own order).
    expect([...getInteractionTypes()]).toEqual(['Hydrogen Bond', 'Pi Stacking']);

    // A blank click clears the focus: labels go (children first) and so do the types.
    fixture.applied.length = 0;
    fixture.focus.next(undefined);
    await settle();
    expect(fixture.deleted).toEqual(['ms/anno/focus/text/repr', 'ms/anno/focus/text/shape']);
    expect(getInteractionTypes()).toEqual([]);
  });

  it('draws no focus labels while our own interactions overlay labels the object', async () => {
    const interactions = {
      unitsFeatures: new Map([
        [1, unitFeatures(3)],
        [2, unitFeatures(2)],
      ]),
      unitsContacts: new Map(),
      contacts: {
        edges: [
          { unitA: 1, indexA: 0, unitB: 2, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
          { unitA: 1, indexA: 1, unitB: 2, indexB: 1, props: { type: InteractionType.PiStacking, flag: 0 } },
        ],
      },
    };
    const projection = {
      objects: [],
      measurements: [],
      overlays: [
        {
          id: 'ov1',
          kind: 'interactions',
          visible: true,
          color: '#be185d',
          label: 'Interactions',
          showLabels: true,
          markers: [],
          segments: [
            {
              from: { objectId: 'obj', key: 'B:1:MK1:C1' },
              to: { objectId: 'obj', key: 'A:1:GLY:CA' },
              label: 'Hydrogen Bond',
              text: '3.00',
            },
          ],
        },
      ],
    };
    const fixture = makeFixture(interactions, projection);
    fixture.focus.next(focusEntry());
    await settle();

    // The overlay already labels this object, so the focus adds nothing.
    expect(fixture.applied.find((a) => a.ref === 'ms/anno/focus/text/shape')).toBeUndefined();
    expect([...getInteractionTypes()]).toEqual([]);

    // Turning the overlay labels off brings the focus labels back.
    projection.overlays[0]!.showLabels = false;
    (fixture.adapter as any).latestProjection = projection;
    (fixture.adapter as any).syncFocusLabelSuppression();
    await settle();
    const entries = labelEntries(fixture.applied);
    expect(entries.map((entry) => entry.text)).toEqual(['3.00', '4.12']);
    expect([...getInteractionTypes()]).toEqual(['Hydrogen Bond', 'Pi Stacking']);
  });

  it('drops a superseded focus instead of drawing stale labels', async () => {
    const interactions = {
      unitsFeatures: new Map([
        [1, unitFeatures(3)],
        [2, unitFeatures(2)],
      ]),
      unitsContacts: new Map(),
      contacts: {
        edges: [
          { unitA: 1, indexA: 0, unitB: 2, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
          { unitA: 1, indexA: 1, unitB: 2, indexB: 1, props: { type: InteractionType.PiStacking, flag: 0 } },
        ],
      },
    };
    const fixture = makeFixture(interactions);
    // Two clicks in a row: the first computation is still running when the
    // second focus arrives.
    fixture.focus.next(focusEntry([0]));
    fixture.focus.next(focusEntry([1]));
    await settle();

    const entries = labelEntries(fixture.applied);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.text).toBe('4.12');
    expect([...getInteractionTypes()]).toEqual(['Pi Stacking']);
  });

  it('clears the labels when the focused object is removed', async () => {
    const interactions = {
      unitsFeatures: new Map([
        [1, unitFeatures(3)],
        [2, unitFeatures(2)],
      ]),
      unitsContacts: new Map(),
      contacts: {
        edges: [
          { unitA: 1, indexA: 0, unitB: 2, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
        ],
      },
    };
    const fixture = makeFixture(interactions);
    fixture.focus.next(focusEntry());
    await settle();
    expect(getInteractionTypes()).toEqual(['Hydrogen Bond']);

    await (fixture.adapter as any).removeObject('obj');
    await settle();
    expect(getInteractionTypes()).toEqual([]);
    // The cells died with their structure cell: nothing is left to track.
    expect((fixture.adapter as any).focusLabelRefs).toEqual([]);
  });

  it('never labels a result-row recentering (focusSelection with centerOnly)', async () => {
    const interactions = {
      unitsFeatures: new Map([
        [1, unitFeatures(3)],
        [2, unitFeatures(2)],
      ]),
      unitsContacts: new Map(),
      contacts: {
        edges: [
          { unitA: 1, indexA: 0, unitB: 2, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
        ],
      },
    };
    const fixture = makeFixture(interactions);
    fixture.adapter.focusSelection(new Map([['obj', new Set(['A:1:GLY:CA'])]]), { centerOnly: true });
    await settle();

    expect(fixture.runTaskCalls).toBe(0);
    expect(fixture.applied).toHaveLength(0);
    expect(getInteractionTypes()).toEqual([]);
  });

  it('clears the labels when the adapter unmounts', async () => {
    const interactions = {
      unitsFeatures: new Map([
        [1, unitFeatures(3)],
        [2, unitFeatures(2)],
      ]),
      unitsContacts: new Map(),
      contacts: {
        edges: [
          { unitA: 1, indexA: 0, unitB: 2, indexB: 0, props: { type: InteractionType.HydrogenBond, flag: 0 } },
        ],
      },
    };
    const fixture = makeFixture(interactions);
    (fixture.adapter as any).container = { classList: { remove: () => {} }, style: {} };
    fixture.focus.next(focusEntry());
    await settle();
    expect(getInteractionTypes()).toEqual(['Hydrogen Bond']);

    await fixture.adapter.unmount();
    await settle();
    expect(getInteractionTypes()).toEqual([]);
    // The subscription is gone with the plugin.
    expect(fixture.focus.size).toBe(0);
  });

  it('keeps a valid MolstarAdapter class contract', () => {
    expect(new MolstarAdapter()).toBeInstanceOf(MolstarAdapter);
  });
});
