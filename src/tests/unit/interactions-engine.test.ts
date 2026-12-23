import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { parsePdbRawAtomsFallback } from '@/domain/pdb';
import type { AnalysisResultInternal, DomainState } from '@/domain/state';
import type {
  ViewerCallbacks,
  ViewerLoadParams,
  ViewerLoadedObject,
  ViewerNativeInteraction,
  ViewerPort,
} from '@/engine/types';

// ---------------------------------------------------------------------------
// A3: the two interaction engines are labelled as what they are, thresholds are
// applied to the unrounded distance, an empty native result is a real zero-hit
// result (never a silent fallback), and an environment the screen cannot
// classify fails explicitly instead of returning a misleading empty table.
// ---------------------------------------------------------------------------

function atomLine(
  record: 'ATOM  ' | 'HETATM',
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
  x: number,
  y: number,
  z: number,
  elem: string,
): string {
  const line = Array.from({ length: 80 }, () => ' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, record);
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(resi).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

/** Ligand atom at the origin, one polymer partner atom `distance` Å away. */
function pairPdb(
  ligand: { name: string; elem: string },
  partner: { name: string; resn: string; elem: string },
  distance: number,
): string {
  return [
    atomLine('HETATM', 1, ligand.name, 'LIG', 'L', 1, 0, 0, 0, ligand.elem),
    atomLine('ATOM  ', 2, partner.name, partner.resn, 'A', 1, distance, 0, 0, partner.elem),
  ].join('\n');
}

const POLAR_LIGAND = { name: 'O1', elem: 'O' };
const H_BOND_PARTNER = { name: 'O', resn: 'ALA', elem: 'O' };
const SALT_BRIDGE_PARTNER = { name: 'OD1', resn: 'ASP', elem: 'O' };
const HYDROPHOBIC_LIGAND = { name: 'C1', elem: 'C' };
const HYDROPHOBIC_PARTNER = { name: 'CB', resn: 'ALA', elem: 'C' };

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function lastResult(session: StudioSession): AnalysisResultInternal {
  const result = domainOf(session).results.at(-1);
  if (!result) throw new Error('no result');
  return result;
}

async function geometricSession(pdb: string): Promise<StudioSession> {
  const session = new StudioSession();
  await session.openPdbText(pdb, 'lig');
  return session;
}

/** Viewer whose native stack returns a fixed contact list. */
class NativeViewer {
  callbacks: ViewerCallbacks | null = null;
  computeCalls = 0;

  constructor(private readonly contacts: ViewerNativeInteraction[]) {}

  async mount(_container: HTMLElement, callbacks: ViewerCallbacks): Promise<void> {
    this.callbacks = callbacks;
  }
  async unmount(): Promise<void> {}
  isMounted(): boolean {
    return true;
  }
  async loadObject(_objectId: string, params: ViewerLoadParams): Promise<ViewerLoadedObject> {
    return { rawAtoms: parsePdbRawAtomsFallback(params.sourceText), bonds: [], title: params.name ?? 'lig' };
  }
  async removeObject(): Promise<void> {}
  async clearObjects(): Promise<void> {}
  project(): void {}
  focusSelection(): void {}
  resetCamera(): void {}
  setMousePreset(): void {}
  setPointerIntent(): void {}
  async capturePng(): Promise<void> {}
  setXRay(): void {}
  pickAtomAt(): undefined {
    return undefined;
  }
  findAtom(): undefined {
    return undefined;
  }
  projectAtom(): undefined {
    return undefined;
  }
  getCameraSnapshot(): unknown {
    return null;
  }
  setCameraSnapshot(): void {}
  async computeInteractions(): Promise<ViewerNativeInteraction[]> {
    this.computeCalls += 1;
    return this.contacts;
  }
  describeInteractionThresholds(): { provider: string; enabled: boolean; distanceMax: number | null }[] {
    return [
      { provider: 'hydrogen-bonds', enabled: true, distanceMax: 3.5 },
      { provider: 'weak-hydrogen-bonds', enabled: false, distanceMax: null },
    ];
  }
}

async function nativeSession(pdb: string, contacts: ViewerNativeInteraction[]): Promise<{ session: StudioSession; viewer: NativeViewer }> {
  const viewer = new NativeViewer(contacts);
  const session = new StudioSession({ createViewer: async () => viewer as unknown as ViewerPort });
  await session.mountViewer({} as HTMLElement);
  await session.openPdbText(pdb, 'lig');
  return { session, viewer };
}

describe('interaction thresholds are applied to the unrounded distance (A3)', () => {
  const cases: {
    label: string;
    ligand: { name: string; elem: string };
    partner: { name: string; resn: string; elem: string };
    category: string;
    hits: number[];
    misses: number[];
  }[] = [
    {
      label: 'H-bond ≤ 3.5 Å',
      ligand: POLAR_LIGAND,
      partner: H_BOND_PARTNER,
      category: 'H-bond candidate',
      hits: [3.499, 3.5],
      misses: [3.501],
    },
    {
      label: 'salt bridge ≤ 4.0 Å',
      ligand: POLAR_LIGAND,
      partner: SALT_BRIDGE_PARTNER,
      category: 'Salt bridge candidate',
      hits: [3.999, 4.0],
      misses: [4.001],
    },
    {
      label: 'hydrophobic ≤ 4.0 Å',
      ligand: HYDROPHOBIC_LIGAND,
      partner: HYDROPHOBIC_PARTNER,
      category: 'Hydrophobic candidate',
      hits: [3.999, 4.0],
      misses: [4.001],
    },
  ];

  for (const testCase of cases) {
    for (const distance of testCase.hits) {
      it(`classifies ${testCase.label} at ${distance} Å`, async () => {
        const session = await geometricSession(pairPdb(testCase.ligand, testCase.partner, distance));
        const outcome = await session.executeCommand('interactions resn LIG, 5, engine=geometric');
        expect(outcome.status).toBe('ok');
        const result = lastResult(session);
        expect(result.rows).toHaveLength(1);
        expect(result.rows[0]!.values.interaction).toBe(testCase.category);
        expect(result.rows[0]!.values.distance).toBe(Math.round(distance * 100) / 100);
        // The machine value keeps the unrounded distance behind the cell.
        expect(result.rows[0]!.identity?.machine.distance_A).toBeCloseTo(distance, 6);
      });
    }

    for (const distance of testCase.misses) {
      it(`drops ${testCase.label} at ${distance} Å even though the cell would round to the threshold`, async () => {
        const session = await geometricSession(pairPdb(testCase.ligand, testCase.partner, distance));
        const outcome = await session.executeCommand('interactions resn LIG, 5, engine=geometric');
        expect(outcome.status).toBe('ok');
        const result = lastResult(session);
        expect(result.rows).toHaveLength(0);
        expect(result.warnings.join(' ')).toMatch(/No interactions found within 4 Å/);
      });
    }
  }
});

describe('interaction engine labelling (A3)', () => {
  it('marks explicit engine=geometric as the geometric screen and records what it ran with', async () => {
    const session = await geometricSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3));
    const outcome = await session.executeCommand('interactions resn LIG, 5, engine=geometric');
    expect(outcome.status).toBe('ok');
    expect(outcome.message).toContain('geometric screen');

    const result = lastResult(session);
    expect(result.title).toBe('Ligand interactions · geometric screen');
    expect(result.provenance.algorithm).toBe('contacts-heuristic');
    expect(result.provenance.algorithmVersion).toBe('2.0.0');
    expect(result.provenance.parameters).toMatchObject({
      engine: 'geometric-screen',
      cutoffRequested: 5,
      cutoffEffective: 4,
      hbond: 3.5,
      // Only the object carrying the ligand was searched.
      scope: 'reference-objects',
      ligandAtoms: 1,
    });
    expect(result.warnings.join(' ')).toMatch(/heavy-atom heuristic/);
    // The screen derives no angle, and says why the cell is empty.
    expect(result.rows[0]!.identity?.missing?.angle).toBeTruthy();
    expect(result.rows[0]!.values.object).toBe('lig');
    // A geometric category is a heavy-atom candidate, never a confirmed bond.
    expect(result.rows[0]!.values.interaction).toBe('H-bond candidate');
  });

  it('keeps an empty native result as a zero-hit native result instead of falling back', async () => {
    // The fixture would produce a geometric H-bond row, so a fallback would show.
    const { session } = await nativeSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3), []);
    const outcome = await session.executeCommand('interactions resn LIG, 5');
    expect(outcome.status).toBe('ok');

    const result = lastResult(session);
    expect(result.title).toBe('Ligand interactions · Mol* native');
    expect(result.provenance.algorithm).toBe('molstar-nci');
    expect(result.rows).toHaveLength(0);
    expect(result.warnings.join(' ')).toMatch(/Mol\* native providers found no contacts within 5 Å/);
    expect(result.provenance.parameters).toMatchObject({
      engine: 'molstar-native',
      cutoffRequested: 5,
      // The widest enabled provider threshold — not a universal cutoff.
      cutoffProviderCap: 3.5,
      scope: 'reference-objects',
      filteredContactsExcluded: true,
      'threshold.hydrogen-bonds': 3.5,
      'threshold.weak-hydrogen-bonds': 'off',
    });
    // The hydrogen-bond provider classifies at 3.5 Å, so a single "effective
    // 5 Å" scalar would misdescribe the run: none is recorded.
    expect(result.provenance.parameters.cutoffEffective).toBeUndefined();
    expect(String(result.provenance.parameters.cutoffSemantics)).toMatch(/not a universal classification cutoff/);
    expect(String(result.provenance.parameters.distanceSemantics)).toMatch(/provider feature distance may differ/);
    expect(result.warnings.join(' ')).toMatch(/not a universal cutoff/);
    expect(result.subtitle).toContain('within provider thresholds (widest 3.5 Å, requested 5 Å)');
  });

  it('records both atom ends of a native contact and why its angle is empty', async () => {
    const { session } = await nativeSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3), [
      {
        category: 'Hydrogen Bond',
        ligandObjectId: 'lig',
        ligandKey: 'L:1:LIG:O1',
        partnerObjectId: 'lig',
        partnerKey: 'A:1:ALA:O',
        distance: 2.987654,
      },
    ]);
    const outcome = await session.executeCommand('interactions resn LIG, 5');
    expect(outcome.status).toBe('ok');

    const result = lastResult(session);
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0]!;
    expect(row.values).toMatchObject({
      interaction: 'Hydrogen Bond',
      ligandAtom: 'O1',
      residue: 'ALA 1',
      chain: 'A',
      proteinAtom: 'O',
      object: 'lig',
      distance: 2.99,
    });
    expect(row.identity?.ends.map((end) => end.role)).toEqual(['ligand', 'partner']);
    expect(row.identity?.ends[0]).toMatchObject({ objectId: 'lig', key: 'L:1:LIG:O1', resn: 'LIG', name: 'O1' });
    expect(row.identity?.ends[1]).toMatchObject({ objectId: 'lig', key: 'A:1:ALA:O', resn: 'ALA', name: 'O' });
    expect(row.identity?.machine.distance_A).toBeCloseTo(2.987654, 6);
    expect(row.identity?.missing?.angle).toMatch(/no bonded hydrogen/);
  });

  it('uses the geometric screen without touching the native stack when engine=geometric', async () => {
    const { session, viewer } = await nativeSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3), []);
    const outcome = await session.executeCommand('interactions resn LIG, 5, engine=geometric');
    expect(outcome.status).toBe('ok');
    expect(viewer.computeCalls).toBe(0);
    expect(lastResult(session).provenance.parameters.engine).toBe('geometric-screen');
  });

  it('runs Mol* native headlessly when engine=native is requested without a viewer', async () => {
    const session = await geometricSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3));
    const outcome = await session.executeCommand('interactions resn LIG, 5, engine=native');
    expect(outcome.status).toBe('ok');
    const result = lastResult(session);
    expect(result.provenance.algorithm).toBe('molstar-nci');
    expect(result.provenance.parameters.engine).toBe('molstar-native');
  });

  it('refuses an environment the geometric screen cannot classify', async () => {
    const ligandOnly = [
      atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, 0, 0, 0, 'O'),
      atomLine('HETATM', 2, 'C1', 'LIG', 'L', 1, 1.2, 0, 0, 'C'),
    ].join('\n');
    const session = await geometricSession(ligandOnly);
    const outcome = await session.executeCommand('interactions resn LIG, 5, engine=geometric');
    expect(outcome.status).toBe('error');
    expect(outcome.message).toMatch(/unsupported environment/);
    expect(outcome.message).toMatch(/no polymer atoms are loaded/);
    expect(domainOf(session).results).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Review: two independently loaded objects do not share a coordinate frame, so
// the screen must not measure a distance across them unless that is asked for
// explicitly; the engine that ran records the objects it actually searched; and
// a contact angle records how it was obtained.
// ---------------------------------------------------------------------------

const LIGAND_ONLY = atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, 0, 0, 0, 'O');
const POLYMER_ONLY = atomLine('ATOM  ', 1, 'O', 'ALA', 'A', 1, 3, 0, 0, 'O');

async function twoObjects(ligandPdb: string, envPdb: string): Promise<StudioSession> {
  const session = new StudioSession();
  await session.openPdbText(ligandPdb, 'lig');
  await session.openPdbText(envPdb, 'env');
  return session;
}

describe('cross-object scope and per-engine inputs', () => {
  it('never pairs a ligand with an environment of another object by default', async () => {
    const session = await twoObjects(LIGAND_ONLY, POLYMER_ONLY);
    const outcome = await session.executeCommand('interactions resn LIG, 5, engine=geometric');
    expect(outcome.status).toBe('error');
    expect(outcome.message).toMatch(/unsupported environment/);
    expect(outcome.message).toMatch(/contain no polymer atoms/);
    expect(outcome.message).toMatch(/scope=all_objects/);
    expect(domainOf(session).results).toHaveLength(0);
  });

  it('restores the cross-object screen only on an explicit scope=all_objects, and says what it assumes', async () => {
    const session = await twoObjects(LIGAND_ONLY, POLYMER_ONLY);
    const outcome = await session.executeCommand(
      'interactions resn LIG, 5, engine=geometric, scope=all_objects',
    );
    expect(outcome.status).toBe('ok');
    const result = lastResult(session);
    expect(result.provenance.parameters.scope).toBe('all-objects');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]!.identity?.ends.map((end) => end.objectId)).toEqual(['lig', 'env']);
    expect(result.rows[0]!.values.object).toBe('lig → env');
    expect(result.warnings.join(' ')).toMatch(/shared coordinate frame/);
    expect([...result.provenance.objectIds].sort()).toEqual(['env', 'lig']);
  });

  it('pairs every ligand atom with its own object only, by default', async () => {
    const session = await twoObjects(
      pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3),
      pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3),
    );
    const outcome = await session.executeCommand('interactions resn LIG, 5');
    expect(outcome.status).toBe('ok');
    const result = lastResult(session);
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) {
      const ends = row.identity!.ends;
      expect(ends.map((end) => end.objectId)).toEqual([ends[0]!.objectId, ends[0]!.objectId]);
      expect(row.values.object).not.toContain('→');
    }
    expect(result.warnings.join(' ')).not.toMatch(/shared coordinate frame/);
    expect([...result.provenance.objectIds].sort()).toEqual(['env', 'lig']);
  });

  it('refuses scope=all_objects with the native engine instead of silently narrowing it', async () => {
    const { session, viewer } = await nativeSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3), []);
    for (const command of [
      'interactions resn LIG, 5, scope=all_objects',
      'interactions resn LIG, 5, engine=native, scope=all_objects',
    ]) {
      const outcome = await session.executeCommand(command);
      expect(outcome.status).toBe('error');
      expect(outcome.message).toMatch(/needs the geometric screen/);
    }
    expect(viewer.computeCalls).toBe(0);
    expect(domainOf(session).results).toHaveLength(0);
  });

  it('records only the objects the engine actually searched', async () => {
    const { session } = await nativeSession(pairPdb(POLAR_LIGAND, H_BOND_PARTNER, 3), [
      {
        category: 'Hydrogen Bond',
        ligandObjectId: 'lig',
        ligandKey: 'L:1:LIG:O1',
        partnerObjectId: 'lig',
        partnerKey: 'A:1:ALA:O',
        distance: 3,
      },
    ]);
    // A second object without any ligand atom: the native stack never visits it,
    // so editing it must not be recorded as an input of this result.
    await session.openPdbText(POLYMER_ONLY, 'other');
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const result = lastResult(session);
    expect(result.provenance.parameters.engine).toBe('molstar-native');
    expect(result.provenance.objectIds).toEqual(['lig']);
  });
});

describe('native contact angle provenance', () => {
  const CONTACT: ViewerNativeInteraction = {
    category: 'Hydrogen Bond',
    ligandObjectId: 'lig',
    ligandKey: 'L:1:LIG:O1',
    partnerObjectId: 'lig',
    partnerKey: 'A:1:ALA:O',
    distance: 3,
  };

  /** Angle at `vertex` between the rays to `a` and `b`, recomputed here. */
  function angleAt(
    a: { x: number; y: number; z: number },
    vertex: { x: number; y: number; z: number },
    b: { x: number; y: number; z: number },
  ): number {
    const v1 = [a.x - vertex.x, a.y - vertex.y, a.z - vertex.z];
    const v2 = [b.x - vertex.x, b.y - vertex.y, b.z - vertex.z];
    const n1 = Math.hypot(v1[0]!, v1[1]!, v1[2]!);
    const n2 = Math.hypot(v2[0]!, v2[1]!, v2[2]!);
    const cos = (v1[0]! * v2[0]! + v1[1]! * v2[1]! + v1[2]! * v2[2]!) / (n1 * n2);
    return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
  }

  it('records an explicit D–H···A angle when a bonded hydrogen exists', async () => {
    const ligand = { x: 0, y: 0, z: 0 };
    const donor = { x: 3, y: 0, z: 0 };
    // The hydrogen sits between donor and acceptor, off the D···A axis.
    const hydrogen = { x: 2, y: 0.5, z: 0 };
    const pdb = [
      atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, ligand.x, ligand.y, ligand.z, 'O'),
      atomLine('ATOM  ', 2, 'O', 'ALA', 'A', 1, donor.x, donor.y, donor.z, 'O'),
      atomLine('ATOM  ', 3, 'H', 'ALA', 'A', 1, hydrogen.x, hydrogen.y, hydrogen.z, 'H'),
    ].join('\n');
    const { session } = await nativeSession(pdb, [CONTACT]);
    domainOf(session).objects[0]!.bonds = [{ a: 'A:1:ALA:O', b: 'A:1:ALA:H' }];

    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const row = lastResult(session).rows[0]!;
    // The angle is the D–H···A angle (vertex at the hydrogen), not an
    // approximation, and it says so.
    const expected = angleAt(donor, hydrogen, ligand);
    expect(row.identity?.machine.angle_method).toBe('explicit-hydrogen');
    expect(row.identity?.machine.angle_deg).toBeCloseTo(expected, 6);
    expect(row.values.angle).toBe(expected.toFixed(1));
    expect(row.identity?.missing?.angle).toBeUndefined();
  });

  it('labels a heavy-atom surrogate angle as such', async () => {
    const ligand = { x: 0, y: 0, z: 0 };
    const partner = { x: 3, y: 0, z: 0 };
    const neighbour = { x: 4, y: 1, z: 0 };
    const pdb = [
      atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, ligand.x, ligand.y, ligand.z, 'O'),
      atomLine('ATOM  ', 2, 'O', 'ALA', 'A', 1, partner.x, partner.y, partner.z, 'O'),
      atomLine('ATOM  ', 3, 'CB', 'ALA', 'A', 1, neighbour.x, neighbour.y, neighbour.z, 'C'),
    ].join('\n');
    const { session } = await nativeSession(pdb, [CONTACT]);
    domainOf(session).objects[0]!.bonds = [{ a: 'A:1:ALA:O', b: 'A:1:ALA:CB' }];

    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
    const row = lastResult(session).rows[0]!;
    // Without a bonded hydrogen the donor direction is only approximated by the
    // partner's heavy neighbour, and the row must not pretend otherwise.
    const expected = angleAt(neighbour, partner, ligand);
    expect(row.identity?.machine.angle_method).toBe('heavy-atom-surrogate');
    expect(row.identity?.machine.angle_deg).toBeCloseTo(expected, 6);
    expect(row.values.angle).toBe(expected.toFixed(1));
  });
});
