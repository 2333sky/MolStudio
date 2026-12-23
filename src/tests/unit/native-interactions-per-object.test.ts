import { describe, expect, it } from 'vitest';
import { MolstarAdapter } from '@/engine/molstarAdapter';
import { addRecord } from './adapter-harness';

// ---------------------------------------------------------------------------
// A1: Mol* native contacts are computed and de-duplicated per object. Atom keys
// are only unique inside one object, so the same category + atom-key pair in
// two objects is two contacts; the intra-object bidirectional edge is still
// collapsed into one row.
// ---------------------------------------------------------------------------

const HYDROGEN_BOND = 4; // InteractionType.HydrogenBond
const FILTERED = 1; // InteractionFlag.Filtered

interface FakeEdge {
  a: number;
  b: number;
  type: number;
  flag?: number;
}

/**
 * Minimal stand-in for Mol*'s computed interactions: `features` maps a feature
 * index to element indices of the unit, `edges` are the intra-unit contacts
 * (each real edge is reported in both directions).
 */
function fakeInteractions(features: { offsets: number[]; members: number[] }, edges: FakeEdge[]): any {
  return {
    unitsFeatures: {
      get: () => ({ count: features.offsets.length - 1, offsets: features.offsets, members: features.members }),
    },
    unitsContacts: {
      get: () => ({
        a: edges.map((edge) => edge.a),
        b: edges.map((edge) => edge.b),
        edgeProps: { type: edges.map((edge) => edge.type), flag: edges.map((edge) => edge.flag ?? 0) },
      }),
    },
    contacts: { edges: [] },
  };
}

class StubAdapter extends MolstarAdapter {
  providerCalls: string[] = [];

  constructor(private readonly interactions: () => any) {
    super();
  }

  protected async runInteractionProviders(record: any, _providers: unknown): Promise<any> {
    this.providerCalls.push(record.objectId);
    return this.interactions();
  }
}

/** One unit whose element 0 is the ligand atom and element 1 the partner atom. */
function twoAtomObject(
  adapter: MolstarAdapter,
  objectId: string,
  positions: { ligand: [number, number, number]; partner: [number, number, number] },
): void {
  const unit = { id: 1 } as any;
  const keys = ['B:1:MK1:C1', 'A:1:GLY:CA'];
  addRecord(
    adapter,
    objectId,
    [
      { key: keys[0], chain: 'B', resi: '1', resn: 'MK1', name: 'C1', x: positions.ligand[0], y: positions.ligand[1], z: positions.ligand[2] },
      { key: keys[1], chain: 'A', resi: '1', resn: 'GLY', name: 'CA', x: positions.partner[0], y: positions.partner[1], z: positions.partner[2] },
    ] as any,
    { structure: { units: [unit] }, atomsByUnit: new Map([[unit, keys]]) },
  );
}

const BIDIRECTIONAL = [
  { a: 0, b: 1, type: HYDROGEN_BOND },
  { a: 1, b: 0, type: HYDROGEN_BOND },
];

describe('MolstarAdapter native interactions are per object (A1)', () => {
  it('counts the same atom-key pair in two objects as two contacts', async () => {
    const adapter = new StubAdapter(() =>
      fakeInteractions({ offsets: [0, 1, 2], members: [0, 1] }, BIDIRECTIONAL),
    );
    // Same keys, same coordinates: only the object id tells the two apart.
    twoAtomObject(adapter, 'obj1', { ligand: [0, 0, 0], partner: [3, 0, 0] });
    twoAtomObject(adapter, 'obj2', { ligand: [0, 0, 0], partner: [3, 0, 0] });

    const contacts = await adapter.computeInteractions(
      new Map([
        ['obj1', new Set(['B:1:MK1:C1'])],
        ['obj2', new Set(['B:1:MK1:C1'])],
      ]),
      4,
    );

    expect(contacts).toHaveLength(2);
    expect(contacts.map((contact) => contact.ligandObjectId).sort()).toEqual(['obj1', 'obj2']);
    for (const contact of contacts) {
      expect(contact.category).toBe('Hydrogen Bond');
      expect(contact.ligandKey).toBe('B:1:MK1:C1');
      expect(contact.partnerKey).toBe('A:1:GLY:CA');
      // The ligand and the partner are always reported from the same object.
      expect(contact.partnerObjectId).toBe(contact.ligandObjectId);
      expect(contact.distance).toBeCloseTo(3, 6);
    }
    // One provider run per object, never a joint cross-object computation.
    expect(adapter.providerCalls.sort()).toEqual(['obj1', 'obj2']);
  });

  it('gives a single-object run the same rows as that object contributes to a joint run', async () => {
    const build = (): StubAdapter => {
      const adapter = new StubAdapter(() =>
        fakeInteractions({ offsets: [0, 1, 2], members: [0, 1] }, BIDIRECTIONAL),
      );
      twoAtomObject(adapter, 'obj1', { ligand: [0, 0, 0], partner: [2.5, 0, 0] });
      twoAtomObject(adapter, 'obj2', { ligand: [10, 0, 0], partner: [13.5, 0, 0] });
      return adapter;
    };

    const joint = await build().computeInteractions(
      new Map([
        ['obj1', new Set(['B:1:MK1:C1'])],
        ['obj2', new Set(['B:1:MK1:C1'])],
      ]),
      4,
    );
    const alone = await build().computeInteractions(new Map([['obj1', new Set(['B:1:MK1:C1'])]]), 4);

    expect(alone).toHaveLength(1);
    expect(joint.filter((contact) => contact.ligandObjectId === 'obj1')).toEqual(alone);
  });

  it('does not depend on the order the objects are requested in', async () => {
    const build = (): StubAdapter => {
      const adapter = new StubAdapter(() =>
        fakeInteractions({ offsets: [0, 1, 2], members: [0, 1] }, BIDIRECTIONAL),
      );
      twoAtomObject(adapter, 'obj1', { ligand: [0, 0, 0], partner: [3, 0, 0] });
      twoAtomObject(adapter, 'obj2', { ligand: [0, 0, 0], partner: [4, 0, 0] });
      return adapter;
    };
    const key = (contact: { ligandObjectId: string; ligandKey: string; partnerKey: string }): string =>
      `${contact.ligandObjectId}|${contact.ligandKey}|${contact.partnerKey}`;

    const forward = await build().computeInteractions(
      new Map([
        ['obj1', new Set(['B:1:MK1:C1'])],
        ['obj2', new Set(['B:1:MK1:C1'])],
      ]),
      4,
    );
    const reversed = await build().computeInteractions(
      new Map([
        ['obj2', new Set(['B:1:MK1:C1'])],
        ['obj1', new Set(['B:1:MK1:C1'])],
      ]),
      4,
    );

    expect(forward).toHaveLength(2);
    expect(reversed).toHaveLength(2);
    expect(reversed.map(key).sort()).toEqual(forward.map(key).sort());
  });

  it('still collapses both directions of one intra-object edge and skips filtered edges', async () => {
    const adapter = new StubAdapter(() =>
      fakeInteractions({ offsets: [0, 1, 2], members: [0, 1] }, [
        ...BIDIRECTIONAL,
        { a: 0, b: 1, type: 6, flag: FILTERED },
      ]),
    );
    twoAtomObject(adapter, 'obj1', { ligand: [0, 0, 0], partner: [3, 0, 0] });

    const contacts = await adapter.computeInteractions(new Map([['obj1', new Set(['B:1:MK1:C1'])]]), 4);

    expect(contacts).toHaveLength(1);
    expect(contacts[0]!.category).toBe('Hydrogen Bond');
  });

  it('reports the closest representative atom pair, not the feature centroid', async () => {
    const adapter = new StubAdapter(() =>
      fakeInteractions({ offsets: [0, 2, 4], members: [0, 1, 2, 3] }, [{ a: 0, b: 1, type: HYDROGEN_BOND }]),
    );
    const unit = { id: 1 } as any;
    const keys = ['B:1:MK1:C1', 'B:1:MK1:C2', 'A:1:GLY:CA', 'A:1:GLY:CB'];
    addRecord(
      adapter,
      'obj1',
      [
        { key: keys[0], chain: 'B', resi: '1', resn: 'MK1', name: 'C1', x: 0, y: 0, z: 0 },
        { key: keys[1], chain: 'B', resi: '1', resn: 'MK1', name: 'C2', x: 0, y: 6, z: 0 },
        { key: keys[2], chain: 'A', resi: '1', resn: 'GLY', name: 'CA', x: 0, y: 7.5, z: 0 },
        { key: keys[3], chain: 'A', resi: '1', resn: 'GLY', name: 'CB', x: 0, y: 20, z: 0 },
      ] as any,
      { structure: { units: [unit] }, atomsByUnit: new Map([[unit, keys]]) },
    );

    const contacts = await adapter.computeInteractions(new Map([['obj1', new Set(keys.slice(0, 2))]]), 4);

    expect(contacts).toHaveLength(1);
    expect(contacts[0]!.ligandKey).toBe('B:1:MK1:C2');
    expect(contacts[0]!.partnerKey).toBe('A:1:GLY:CA');
    expect(contacts[0]!.distance).toBeCloseTo(1.5, 6);
  });
});
