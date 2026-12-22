import { beforeEach, describe, expect, it } from 'vitest';
import type { MolstarAdapter } from '@/engine/molstarAdapter';
import type { AtomRecord } from '@/domain/atoms';
import { DEFAULT_CLIPPING } from '@/domain/clipping';
import { addRecord, makeAdapterFixture } from './adapter-harness';

// ---------------------------------------------------------------------------
// Domain colours for Mol*'s NATIVE focus representation: the overpaint layer
// MolStudio keeps under `structure-focus-target-repr` /
// `structure-focus-surr-repr` so a colour change is visible on the focused
// residue even when no MolStudio representation draws those atoms.
// ---------------------------------------------------------------------------

const TARGET_REPR = 'focus-target-repr';
const SURR_REPR = 'focus-surr-repr';
const NCI_REPR = 'focus-surr-nci-repr';
const ROOT_REF = 'ms/root/obj';

interface Op {
  kind: 'apply' | 'update' | 'delete';
  parent?: string;
  ref?: string;
  tags?: string[];
  params?: any;
}

interface TreeNode {
  ref: string;
  tags?: string[];
}

/** Enough of a Mol* state tree for StateSelection's tag lookups. */
class FakeTree {
  private nodes = new Map<string, TreeNode>();
  private kids = new Map<string, Set<string>>();
  transforms = { get: (ref: string) => this.nodes.get(ref) };
  children = { get: (ref: string) => this.kids.get(ref) ?? new Set<string>() };

  add(ref: string, parent?: string, tags?: string[]): void {
    this.nodes.set(ref, { ref, tags });
    if (!parent) return;
    let set = this.kids.get(parent);
    if (!set) {
      set = new Set<string>();
      this.kids.set(parent, set);
    }
    set.add(ref);
  }

  remove(ref: string): void {
    this.nodes.delete(ref);
    this.kids.delete(ref);
    for (const set of this.kids.values()) set.delete(ref);
  }

  has(ref: string): boolean {
    return this.nodes.has(ref);
  }

  tagsOf(ref: string): string[] | undefined {
    return this.nodes.get(ref)?.tags;
  }
}

class FakeSubject {
  private subs = new Set<(value: any) => void>();
  subscribe(next: (value: any) => void): { unsubscribe(): void } {
    this.subs.add(next);
    return {
      unsubscribe: () => {
        this.subs.delete(next);
      },
    };
  }
  next(value: any = { state: {} }): void {
    for (const sub of [...this.subs]) sub(value);
  }
  get size(): number {
    return this.subs.size;
  }
}

function atom(key: string, residueKey: string | undefined, x: number, y: number, z: number): AtomRecord {
  return {
    key,
    chain: 'A',
    resi: residueKey ?? '1',
    resn: 'GLY',
    name: 'CA',
    x,
    y,
    z,
    ...(residueKey ? { residueKey } : {}),
  } as unknown as AtomRecord;
}

const ATOMS = [
  atom('A:1:GLY:CA', 'A|1', 0, 0, 0),
  atom('A:2:GLY:CA', 'A|2', 4, 0, 0),
  atom('A:3:GLY:CA', 'A|3', 8, 0, 0),
];

interface Fixture {
  adapter: MolstarAdapter;
  plugin: any;
  tree: FakeTree;
  ops: Op[];
  changed: FakeSubject;
  projection: any;
}

function makeFixture(): Fixture {
  const { adapter, plugin } = makeAdapterFixture();
  const tree = new FakeTree();
  const ops: Op[] = [];
  const changed = new FakeSubject();
  let seq = 0;
  plugin.state.data = {
    tree,
    events: { changed },
    build: () => {
      const b: any = {
        to: (parent: string) => ({
          apply: (_transformer: any, params: any, options?: { ref?: string; tags?: string | string[] }) => {
            const ref = options?.ref ?? `auto-${++seq}`;
            const tags = options?.tags === undefined ? undefined : [options.tags].flat();
            tree.add(ref, parent, tags);
            ops.push({ kind: 'apply', parent, ref, tags, params });
            return b;
          },
          update: (params: any) => {
            ops.push({ kind: 'update', parent, ref: parent, params });
            return b;
          },
        }),
        delete: (ref: string) => {
          tree.remove(ref);
          ops.push({ kind: 'delete', ref });
          return b;
        },
        commit: async () => undefined,
      };
      return b;
    },
  };

  addRecord(adapter, 'obj', ATOMS, { rootRef: ROOT_REF, structure: { tag: 'obj' } });
  // Bundles are only carriers of atom keys here; the real loci mapping is
  // covered by the projection tests.
  (adapter as any).bundleForStructure = (structure: any, keys: Iterable<string>) => ({
    structure,
    keys: [...keys].sort(),
  });

  // The native focus cells Mol* creates for the focused structure.
  tree.add(ROOT_REF);
  tree.add('focus-target-sel', ROOT_REF, ['structure-focus-target-sel']);
  tree.add(TARGET_REPR, 'focus-target-sel', ['structure-focus-target-repr']);
  tree.add('focus-surr-sel', ROOT_REF, ['structure-focus-surr-sel']);
  tree.add(SURR_REPR, 'focus-surr-sel', ['structure-focus-surr-repr']);
  tree.add(NCI_REPR, 'focus-surr-sel', ['structure-focus-surr-nci-repr']);

  const projection = {
    objects: [
      {
        objectId: 'obj',
        visible: true,
        masks: {
          cartoon: new Set(ATOMS.map((a) => a.key)),
          sticks: new Set<string>(),
          spheres: new Set<string>(),
          surface: new Set<string>(),
          lines: new Set<string>(),
        },
        colors: new Map<string, string>([
          ['A:1:GLY:CA', '#ff0000'],
          ['A:2:GLY:CA', '#ff0000'],
        ]),
        repColors: new Map([['sticks', new Map([['A:1:GLY:CA', '#00ff00']])]]),
        objectColor: '#0000ff',
        labels: new Map<string, string>(),
      },
    ],
    overlays: [],
    measurements: [],
    background: '#ffffff',
    lighting: 'classic',
    clipping: DEFAULT_CLIPPING,
    cameraMode: 'perspective',
    stickRadius: 0.2,
  };
  (adapter as any).latestProjection = projection;
  (adapter as any).subscribeFocusColors();
  return { adapter, plugin, tree, ops, changed, projection };
}

function overpaintApplies(ops: Op[]): Op[] {
  return ops.filter((op) => op.kind === 'apply' && (op.tags ?? []).includes('ms-focus-overpaint'));
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  // no shared state between fixtures
});

describe('domain colours on the native focus representation', () => {
  it('paints every atom-drawing focus cell with the domain colour layers', async () => {
    const { ops, changed } = makeFixture();
    changed.next();
    await settle();

    const applies = overpaintApplies(ops);
    expect(applies.map((op) => op.parent).sort()).toEqual([SURR_REPR, TARGET_REPR]);
    // The interaction cell keeps Mol*'s interaction-type colours.
    expect(applies.some((op) => op.parent === NCI_REPR)).toBe(false);

    const layers = applies[0]!.params.layers as { bundle: any; color: number; clear: boolean }[];
    // Object colour is the lowest layer, atom colour next, `sticks_color` wins.
    expect(layers.map((layer) => layer.color)).toEqual([0x0000ff, 0xff0000, 0x00ff00]);
    expect(layers.every((layer) => layer.clear === false)).toBe(true);
    // Unrestricted: the focus representation also draws atoms no MolStudio mask
    // covers, so the object colour covers every atom of the object.
    expect(layers[0]!.bundle.keys).toEqual(ATOMS.map((a) => a.key).sort());
    expect(layers[1]!.bundle.keys).toEqual(['A:2:GLY:CA']);
    expect(layers[2]!.bundle.keys).toEqual(['A:1:GLY:CA']);
  });

  it('re-applies the layer after Mol* rebuilds the focus cells', async () => {
    const { ops, tree, changed } = makeFixture();
    changed.next();
    await settle();
    const first = overpaintApplies(ops);
    expect(first).toHaveLength(2);
    const refs = first.map((op) => op.ref!);
    expect(refs.every((ref) => tree.tagsOf(ref)?.includes('ms-focus-overpaint'))).toBe(true);

    // Nothing changed: a further state update must not commit anything.
    ops.length = 0;
    changed.next();
    await settle();
    expect(ops).toHaveLength(0);

    // Mol* dropped our cells (focus representation rebuilt): they come back.
    for (const ref of refs) tree.remove(ref);
    ops.length = 0;
    changed.next();
    await settle();
    expect(overpaintApplies(ops).map((op) => op.parent).sort()).toEqual([SURR_REPR, TARGET_REPR]);
  });

  it('updates the existing layer in place when the projection colours change', async () => {
    const { ops, tree, projection, changed } = makeFixture();
    changed.next();
    await settle();
    const refs = overpaintApplies(ops).map((op) => op.ref!);
    ops.length = 0;

    projection.objects[0].colors.set('A:3:GLY:CA', '#ffff00');
    changed.next();
    await settle();

    const updates = ops.filter((op) => op.kind === 'update');
    expect(updates.map((op) => op.ref).sort()).toEqual([...refs].sort());
    expect(overpaintApplies(ops)).toHaveLength(0);
    const colors = (updates[0]!.params.layers as { color: number }[]).map((layer) => layer.color);
    expect(colors).toContain(0xffff00);
    // The cells are still the ones created for the first focus.
    expect(refs.every((ref) => tree.has(ref))).toBe(true);
  });

  it('drops the layer when the domain colours go away', async () => {
    const { ops, tree, projection, changed } = makeFixture();
    changed.next();
    await settle();
    const refs = overpaintApplies(ops).map((op) => op.ref!);
    ops.length = 0;

    projection.objects[0].colors = new Map();
    projection.objects[0].repColors = new Map();
    projection.objects[0].objectColor = undefined;
    changed.next();
    await settle();

    expect(ops.filter((op) => op.kind === 'delete').map((op) => op.ref).sort()).toEqual([...refs].sort());
    expect(refs.some((ref) => tree.has(ref))).toBe(false);
    expect(overpaintApplies(ops)).toHaveLength(0);
  });

  it('never touches the focus distance labels', async () => {
    const { adapter, ops, changed } = makeFixture();
    (adapter as any).focusLabelRefs = ['ms/anno/focus/text/repr', 'ms/anno/focus/text/shape'];
    changed.next();
    await settle();
    expect(ops.some((op) => (op.ref ?? '').startsWith('ms/anno/focus/text'))).toBe(false);
    expect(ops.some((op) => (op.parent ?? '').startsWith('ms/anno/focus/text'))).toBe(false);
  });

  it('syncs from a focus entry, not only from state updates', async () => {
    const { adapter, ops } = makeFixture();
    (adapter as any).handleFocusEntry({ loci: { kind: 'empty-loci' } });
    await settle();
    expect(overpaintApplies(ops)).toHaveLength(2);
  });

  it('forgets the layers when the focused object is removed', async () => {
    const { adapter, ops, changed } = makeFixture();
    changed.next();
    await settle();
    expect((adapter as any).focusColorApplied.size).toBe(2);

    await adapter.removeObject('obj');
    expect((adapter as any).focusColorApplied.size).toBe(0);
    ops.length = 0;
    changed.next();
    await settle();
    expect(ops).toHaveLength(0);
  });

  it('drops its state subscription and bookkeeping on unmount', async () => {
    const { adapter, changed } = makeFixture();
    changed.next();
    await settle();
    expect((adapter as any).focusColorApplied.size).toBe(2);

    (adapter as any).container = { classList: { remove: () => {} }, style: {} };
    await adapter.unmount();
    expect(changed.size).toBe(0);
    expect((adapter as any).focusColorApplied.size).toBe(0);
  });
});
