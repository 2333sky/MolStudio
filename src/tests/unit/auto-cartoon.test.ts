import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioSession } from '@/stores/session';
import { deriveProjection } from '@/stores/derive';
import { REP_KINDS, type DomainState } from '@/domain/state';
import { serializeProject } from '@/persistence/project';
import { applyDefaultRepresentations } from '@/commands/handlers/system';

/**
 * Regression tests for PyMOL-style classified default representations on ingest
 * (`SelectorClassifyAtoms` + `preset.classified` + `Selector.cpp` `NAtom < 50`):
 * - polymer atoms get `cartoon`;
 * - organic small molecules get `sticks`;
 * - water/solvent and metal/inorganic atoms also get `sticks` (rendered by the
 *   viewer with Mol*'s native `ball-and-stick` style: water at preset alpha 0.6,
 *   ions opaque), while `spheres` (full vdW `spacefill`) stays empty unless the
 *   user explicitly runs `show spheres`;
 * - objects with `< 50` total atoms also add `sticks` on their polymer atoms.
 *
 * Removing `applyDefaultRepresentations` from any ingest path (openPdbText, loadFile,
 * `load`/`fetch`, `create`/`extract`) makes these tests fail.
 */

/** Builds an 80-column PDB atom row that the pure parser understands. */
function atomLine(
  record: 'ATOM  ' | 'HETATM',
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
  x: number,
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
  put(38, '0.000'.padStart(8));
  put(46, '0.000'.padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

/** 5 polymer atoms (chain A) + 3 ligand atoms (chain B, HETATM) = 8 atoms (< 50). */
const PDB = [
  'HEADER    AUTO CARTOON FIXTURE',
  atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 'N'),
  atomLine('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 1.5, 'C'),
  atomLine('ATOM  ', 3, 'C', 'ALA', 'A', 1, 2.5, 'C'),
  atomLine('ATOM  ', 4, 'O', 'ALA', 'A', 1, 3.5, 'O'),
  atomLine('ATOM  ', 5, 'CB', 'ALA', 'A', 1, 4.5, 'C'),
  atomLine('HETATM', 6, 'C1', 'MK1', 'B', 1, 5.5, 'C'),
  atomLine('HETATM', 7, 'O1', 'MK1', 'B', 1, 6.5, 'O'),
  atomLine('HETATM', 8, 'N1', 'MK1', 'B', 1, 7.5, 'N'),
  'END',
].join('\n');

const POLYMER_KEYS = [
  'A:1:ALA:N',
  'A:1:ALA:CA',
  'A:1:ALA:C',
  'A:1:ALA:O',
  'A:1:ALA:CB',
];
const LIGAND_KEYS = ['B:1:MK1:C1', 'B:1:MK1:O1', 'B:1:MK1:N1'];

/** Ligand-only file: HETATM rows only, so no atom is a polymer atom. */
const NO_POLYMER_PDB = [
  'HEADER    NO POLYMER FIXTURE',
  atomLine('HETATM', 1, 'C1', 'MK1', 'B', 1, 0.0, 'C'),
  atomLine('HETATM', 2, 'O1', 'MK1', 'B', 1, 1.5, 'O'),
  'END',
].join('\n');

/** Small mixed object (< 50 atoms): polymer + organic ligand + water + Zn ion. */
const SMALL_MIXED_PDB = [
  'HEADER    SMALL MIXED FIXTURE',
  atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 'N'),
  atomLine('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 1.5, 'C'),
  atomLine('ATOM  ', 3, 'C', 'ALA', 'A', 1, 2.5, 'C'),
  atomLine('ATOM  ', 4, 'O', 'ALA', 'A', 1, 3.5, 'O'),
  atomLine('ATOM  ', 5, 'CB', 'ALA', 'A', 1, 4.5, 'C'),
  atomLine('HETATM', 6, 'C1', 'LIG', 'B', 100, 8.0, 'C'),
  atomLine('HETATM', 7, 'O1', 'LIG', 'B', 100, 9.2, 'O'),
  atomLine('HETATM', 8, 'O', 'HOH', 'B', 201, 15.0, 'O'),
  atomLine('HETATM', 9, 'ZN', 'ZN', 'B', 202, 18.0, 'ZN'),
  'END',
].join('\n');

const SMALL_MIXED_LIG_KEYS = ['B:100:LIG:C1', 'B:100:LIG:O1'];
const SMALL_MIXED_SOLV_ION_KEYS = ['B:201:HOH:O', 'B:202:ZN:ZN'];

/**
 * Large mixed object (>= 50 atoms): 60 ALA atoms + 3 ligand atoms + 2 water O +
 * 1 Zn ion + 5 sulfate atoms (inorganic, no carbon).
 */
function makeBigMixedFixture(): {
  text: string;
  polymerKeys: string[];
  ligKeys: string[];
  solvIonKeys: string[];
} {
  const lines = ['HEADER    BIG MIXED FIXTURE'];
  const polymerKeys: string[] = [];
  let serial = 1;
  for (let resi = 1; resi <= 15; resi++) {
    const names: Array<[string, string]> = [
      ['N', 'N'],
      ['CA', 'C'],
      ['C', 'C'],
      ['O', 'O'],
    ];
    for (const [name, elem] of names) {
      lines.push(atomLine('ATOM  ', serial++, name, 'ALA', 'A', resi, (serial % 10) * 1.4, elem));
      polymerKeys.push(`A:${resi}:ALA:${name}`);
    }
  }
  const ligKeys = ['B:100:LIG:C1', 'B:100:LIG:O1', 'B:100:LIG:N1'];
  lines.push(atomLine('HETATM', serial++, 'C1', 'LIG', 'B', 100, 40.0, 'C'));
  lines.push(atomLine('HETATM', serial++, 'O1', 'LIG', 'B', 100, 41.2, 'O'));
  lines.push(atomLine('HETATM', serial++, 'N1', 'LIG', 'B', 100, 42.4, 'N'));
  const solvIonKeys = [
    'B:201:HOH:O',
    'B:202:HOH:O',
    'B:203:ZN:ZN',
    'B:204:SO4:S',
    'B:204:SO4:O1',
    'B:204:SO4:O2',
    'B:204:SO4:O3',
    'B:204:SO4:O4',
  ];
  lines.push(atomLine('HETATM', serial++, 'O', 'HOH', 'B', 201, 50.0, 'O'));
  lines.push(atomLine('HETATM', serial++, 'O', 'HOH', 'B', 202, 53.0, 'O'));
  lines.push(atomLine('HETATM', serial++, 'ZN', 'ZN', 'B', 203, 56.0, 'ZN'));
  lines.push(atomLine('HETATM', serial++, 'S', 'SO4', 'B', 204, 60.0, 'S'));
  lines.push(atomLine('HETATM', serial++, 'O1', 'SO4', 'B', 204, 61.5, 'O'));
  lines.push(atomLine('HETATM', serial++, 'O2', 'SO4', 'B', 204, 58.5, 'O'));
  lines.push(atomLine('HETATM', serial++, 'O3', 'SO4', 'B', 204, 60.0, 'O'));
  lines.push(atomLine('HETATM', serial++, 'O4', 'SO4', 'B', 204, 60.0, 'O'));
  lines.push('END');
  return { text: lines.join('\n'), polymerKeys, ligKeys, solvIonKeys };
}

const BIG = makeBigMixedFixture();

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function maskOf(session: StudioSession, objectId: string, kind: (typeof REP_KINDS)[number]): string[] {
  const rec = domainOf(session).masks.get(objectId);
  return rec ? [...rec[kind]].sort() : [];
}

function activeReps(session: StudioSession, objectId: string): string[] {
  const row = session.getView().outliner.find((item) => item.id === `obj:${objectId}`);
  return row ? [...row.activeReps] : [];
}

function fileOf(name: string, text: string): File {
  return { name, text: async () => text } as unknown as File;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('classified default representations on ingest', () => {
  it('openPdbText shows cartoon on polymer and sticks on polymer+organic for small (<50 atom) objects', async () => {
    const session = new StudioSession();
    const outcome = await session.openPdbText(PDB, '1hsg');
    expect(outcome.status).toBe('ok');

    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(maskOf(session, '1hsg', 'sticks')).toEqual(
      [...POLYMER_KEYS, ...LIGAND_KEYS].sort(),
    );
    for (const kind of REP_KINDS) {
      if (kind === 'cartoon' || kind === 'sticks') continue;
      expect(maskOf(session, '1hsg', kind)).toEqual([]);
    }
    expect(activeReps(session, '1hsg')).toEqual(['cartoon', 'sticks']);

    const projected = deriveProjection(domainOf(session)).objects[0]!;
    expect([...projected.masks.cartoon].sort()).toEqual([...POLYMER_KEYS].sort());
    expect([...projected.masks.sticks].sort()).toEqual(
      [...POLYMER_KEYS, ...LIGAND_KEYS].sort(),
    );
    for (const key of LIGAND_KEYS) expect(projected.masks.cartoon.has(key)).toBe(false);
  });

  it('small mixed object puts water/metal in default sticks (native ball-and-stick), organic ligand in sticks, polymer in cartoon+sticks, and leaves spheres empty', async () => {
    const session = new StudioSession();
    const outcome = await session.openPdbText(SMALL_MIXED_PDB, 'smallmix');
    expect(outcome.status).toBe('ok');

    expect(maskOf(session, 'smallmix', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(
      [...POLYMER_KEYS, ...SMALL_MIXED_LIG_KEYS, ...SMALL_MIXED_SOLV_ION_KEYS].sort(),
    );
    expect(maskOf(session, 'smallmix', 'spheres')).toEqual([]);
    // Water/ion atoms live in default sticks (native ball-and-stick), never cartoon/spheres.
    for (const k of SMALL_MIXED_SOLV_ION_KEYS) {
      expect(maskOf(session, 'smallmix', 'sticks')).toContain(k);
      expect(maskOf(session, 'smallmix', 'cartoon')).not.toContain(k);
      expect(maskOf(session, 'smallmix', 'spheres')).not.toContain(k);
    }
    expect(activeReps(session, 'smallmix')).toEqual(['cartoon', 'sticks']);
  });

  it('large mixed object (>=50 atoms) applies PyMOL classified cartoon/sticks without polymer sticks and with solvent/ions in native sticks', async () => {
    const session = new StudioSession();
    const outcome = await session.openPdbText(BIG.text, 'bigmix');
    expect(outcome.status).toBe('ok');
    expect(BIG.polymerKeys.length).toBe(60);

    const expectedSticks = [...BIG.ligKeys, ...BIG.solvIonKeys].sort();
    expect(maskOf(session, 'bigmix', 'cartoon')).toEqual([...BIG.polymerKeys].sort());
    expect(maskOf(session, 'bigmix', 'sticks')).toEqual(expectedSticks);
    expect(maskOf(session, 'bigmix', 'spheres')).toEqual([]);
    for (const k of BIG.solvIonKeys) {
      expect(maskOf(session, 'bigmix', 'cartoon')).not.toContain(k);
      expect(maskOf(session, 'bigmix', 'sticks')).toContain(k);
    }
    expect(activeReps(session, 'bigmix')).toEqual(['cartoon', 'sticks']);

    const projected = deriveProjection(domainOf(session)).objects[0]!;
    expect([...projected.masks.sticks].sort()).toEqual(expectedSticks);
    expect([...projected.masks.spheres].sort()).toEqual([]);
  });

  it('loadFile applies the same default as openPdbText', async () => {
    const session = new StudioSession();
    const outcome = await session.loadFile(fileOf('1hsg.pdb', PDB));
    expect(outcome.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(maskOf(session, '1hsg', 'sticks')).toEqual(
      [...POLYMER_KEYS, ...LIGAND_KEYS].sort(),
    );
    expect(activeReps(session, '1hsg')).toEqual(['cartoon', 'sticks']);
  });

  it('the `load <url>` command applies the default', async () => {
    vi.stubGlobal('fetch', async () => new Response(BIG.text, { status: 200, headers: { 'content-type': 'chemical/x-pdb' } }));
    const session = new StudioSession();
    const outcome = await session.executeCommand('load https://example.org/files/bigmix.pdb');
    expect(outcome.status).toBe('ok');
    const id = session.getView().objects[0]!.id;
    expect(maskOf(session, id, 'cartoon')).toEqual([...BIG.polymerKeys].sort());
    expect(maskOf(session, id, 'sticks')).toEqual([...BIG.ligKeys, ...BIG.solvIonKeys].sort());
    expect(maskOf(session, id, 'spheres')).toEqual([]);
  });

  it('the `fetch <pdbId>` command applies the default', async () => {
    vi.stubGlobal('fetch', async () => new Response(BIG.text, { status: 200, headers: { 'content-type': 'chemical/x-pdb' } }));
    const session = new StudioSession();
    const outcome = await session.executeCommand('fetch 1hsg');
    expect(outcome.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...BIG.polymerKeys].sort());
    expect(maskOf(session, '1hsg', 'sticks')).toEqual([...BIG.ligKeys, ...BIG.solvIonKeys].sort());
    expect(maskOf(session, '1hsg', 'spheres')).toEqual([]);
  });

  it('`create` and `extract` apply classified defaults (water/metal extracts default to native sticks, never spheres)', async () => {
    const session = new StudioSession();
    await session.openPdbText(BIG.text, 'bigmix');

    expect((await session.executeCommand('create mixcopy, all')).status).toBe('ok');
    const copyId = session.getView().objects.find((o) => o.name === 'mixcopy')!.id;
    expect(maskOf(session, copyId, 'cartoon')).toEqual([...BIG.polymerKeys].sort());
    expect(maskOf(session, copyId, 'sticks')).toEqual([...BIG.ligKeys, ...BIG.solvIonKeys].sort());
    expect(maskOf(session, copyId, 'spheres')).toEqual([]);

    expect((await session.executeCommand('extract solvmet, resn HOH or resn ZN')).status).toBe('ok');
    const solvId = session.getView().objects.find((o) => o.name === 'solvmet')!.id;
    // `extract` selects from all enabled objects (`bigmix` and `mixcopy`), so assert
    // on the extracted object's own atoms rather than a single chain's key list.
    const solvObj = domainOf(session).objects.find((o) => o.id === solvId)!;
    expect(solvObj.atoms.length).toBe(6);
    expect(solvObj.atoms.every((a) => (!a.isPolymer && !a.isOrganic && a.isSolvent) || a.resn === 'ZN')).toBe(true);
    const solvKeys = solvObj.atoms.map((a) => a.key).sort();
    expect(maskOf(session, solvId, 'cartoon')).toEqual([]);
    expect(maskOf(session, solvId, 'sticks')).toEqual(solvKeys);
    expect(maskOf(session, solvId, 'spheres')).toEqual([]);
    expect(activeReps(session, solvId)).toEqual(['sticks']);

    // One undo removes the extracted object and its default masks together.
    await session.undo();
    expect(domainOf(session).masks.has(solvId)).toBe(false);
  });

  it('applyDefaultRepresentations is a true no-op when nothing matches and never creates masks', () => {
    const state = { masks: new Map() } as unknown as DomainState;
    const fakeObject = { id: 'empty', atoms: [], byKey: new Map() } as any;
    expect(applyDefaultRepresentations(state, fakeObject)).toBe(0);
    expect(state.masks.size).toBe(0);

    const notInByKey = {
      id: 'missing',
      atoms: [{ key: 'A:1:HOH:O', isPolymer: false, isOrganic: false }],
      byKey: new Map(),
    } as any;
    expect(applyDefaultRepresentations(state, notInByKey)).toBe(0);
    expect(state.masks.size).toBe(0);
  });

  it('the default belongs to the load transaction: one undo removes object and all defaults', async () => {
    const session = new StudioSession();
    await session.openPdbText(SMALL_MIXED_PDB, 'smallmix');
    expect(session.getView().canUndo).toBe(true);

    await session.undo();
    expect(session.getView().objects).toHaveLength(0);
    expect(domainOf(session).masks.size).toBe(0);
    expect(session.getView().canRedo).toBe(true);

    await session.redo();
    expect(session.getView().objects).toHaveLength(1);
    expect(maskOf(session, 'smallmix', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(
      [...POLYMER_KEYS, ...SMALL_MIXED_LIG_KEYS, ...SMALL_MIXED_SOLV_ION_KEYS].sort(),
    );
    expect(maskOf(session, 'smallmix', 'spheres')).toEqual([]);
  });

  it('the `load` command default is one undo step as well', async () => {
    vi.stubGlobal('fetch', async () => new Response(PDB, { status: 200, headers: { 'content-type': 'chemical/x-pdb' } }));
    const session = new StudioSession();
    await session.executeCommand('load https://example.org/files/1hsg.pdb');
    expect(domainOf(session).masks.get('1hsg')?.cartoon.size).toBe(POLYMER_KEYS.length);
    expect(domainOf(session).masks.get('1hsg')?.sticks.size).toBe(
      POLYMER_KEYS.length + LIGAND_KEYS.length,
    );

    await session.undo();
    expect(session.getView().objects).toHaveLength(0);
    expect(domainOf(session).masks.size).toBe(0);
  });

  it('does not fight later commands: `hide everything` stays hidden', async () => {
    const session = new StudioSession();
    await session.openPdbText(SMALL_MIXED_PDB, 'smallmix');

    const hidden = await session.executeCommand('hide everything');
    expect(hidden.status).toBe('ok');
    for (const kind of REP_KINDS) expect(maskOf(session, 'smallmix', kind)).toEqual([]);
    expect(activeReps(session, 'smallmix')).toEqual([]);

    // A later load in the same session must not resurrect the hidden object.
    await session.openPdbText(PDB, 'other');
    expect(maskOf(session, 'smallmix', 'cartoon')).toEqual([]);
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual([]);
    expect(maskOf(session, 'smallmix', 'spheres')).toEqual([]);
    expect(maskOf(session, 'other', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
  });

  it('show/hide on the loaded object still behave as before and remain reversible', async () => {
    const session = new StudioSession();
    await session.openPdbText(SMALL_MIXED_PDB, 'smallmix');

    const initialSticks = [
      ...POLYMER_KEYS,
      ...SMALL_MIXED_LIG_KEYS,
      ...SMALL_MIXED_SOLV_ION_KEYS,
    ].sort();
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(initialSticks);

    const again = await session.executeCommand('show cartoon, polymer');
    expect(again.status).toBe('noop');
    const stickAgain = await session.executeCommand('show sticks, resn LIG');
    expect(stickAgain.status).toBe('noop');

    const hideLigSticks = await session.executeCommand('hide sticks, resn LIG');
    expect(hideLigSticks.status).toBe('ok');
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(
      [...POLYMER_KEYS, ...SMALL_MIXED_SOLV_ION_KEYS].sort(),
    );

    const showLigSticks = await session.executeCommand('show sticks, resn LIG');
    expect(showLigSticks.status).toBe('ok');
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(initialSticks);

    // Explicit `show spheres` adds full vdW spacefill membership without removing
    // the atom from `sticks`; `hide spheres` restores pure `ball-and-stick` water.
    const showWaterSpheres = await session.executeCommand('show spheres, resn HOH');
    expect(showWaterSpheres.status).toBe('ok');
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(initialSticks);
    expect(maskOf(session, 'smallmix', 'spheres')).toEqual(['B:201:HOH:O']);

    const hideWaterSpheres = await session.executeCommand('hide spheres, resn HOH');
    expect(hideWaterSpheres.status).toBe('ok');
    expect(maskOf(session, 'smallmix', 'spheres')).toEqual([]);
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(initialSticks);

    const hidden = await session.executeCommand('hide cartoon, polymer');
    expect(hidden.status).toBe('ok');
    expect(maskOf(session, 'smallmix', 'cartoon')).toEqual([]);
    expect(maskOf(session, 'smallmix', 'sticks')).toEqual(initialSticks);
    expect(maskOf(session, 'smallmix', 'spheres')).toEqual([]);

    const shown = await session.executeCommand('show cartoon, chain A');
    expect(shown.status).toBe('ok');
    expect(maskOf(session, 'smallmix', 'cartoon')).toEqual([...POLYMER_KEYS].sort());

    await session.undo();
    expect(maskOf(session, 'smallmix', 'cartoon')).toEqual([]);
  });

  it('loading into a session that already has objects leaves them untouched', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, 'first');
    await session.executeCommand('color red, chain A');
    await session.executeCommand('show spheres, resn MK1');
    const before = {
      masks: REP_KINDS.map((kind) => maskOf(session, 'first', kind)),
      colors: [...(domainOf(session).colors.get('first') ?? new Map())].sort(),
    };

    await session.openPdbText(PDB, 'second');

    expect(REP_KINDS.map((kind) => maskOf(session, 'first', kind))).toEqual(before.masks);
    expect([...(domainOf(session).colors.get('first') ?? new Map())].sort()).toEqual(before.colors);
    expect(maskOf(session, 'second', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(activeReps(session, 'first')).toEqual(['cartoon', 'sticks', 'spheres']);
    expect(activeReps(session, 'second')).toEqual(['cartoon', 'sticks']);
  });

  it('an object without polymer atoms defaults to organic sticks (ligand-only) and never throws', async () => {
    const session = new StudioSession();
    const outcome = await session.openPdbText(NO_POLYMER_PDB, 'ligand-only');
    expect(outcome.status).toBe('ok');
    expect(session.getView().objects).toHaveLength(1);
    const id = session.getView().objects[0]!.id;
    expect(maskOf(session, id, 'cartoon')).toEqual([]);
    expect(maskOf(session, id, 'sticks')).toEqual(['B:1:MK1:C1', 'B:1:MK1:O1']);
    expect(maskOf(session, id, 'spheres')).toEqual([]);
    expect(activeReps(session, id)).toEqual(['sticks']);
  });

  it('opening a project restores the saved representations exactly (no default added)', async () => {
    const source = new StudioSession();
    await source.openPdbText(SMALL_MIXED_PDB, 'smallmix');
    await source.executeCommand('hide everything');
    const hiddenProject = JSON.stringify(
      serializeProject(domainOf(source), { profile: source.getView().profile }),
    );

    const reopened = new StudioSession();
    await reopened.openProjectFile(fileOf('hidden.molstudio.json', hiddenProject));
    expect(reopened.getView().objects).toHaveLength(1);
    for (const kind of REP_KINDS) expect(maskOf(reopened, 'smallmix', kind)).toEqual([]);
    expect(activeReps(reopened, 'smallmix')).toEqual([]);

    // A project that saves partial masks restores exactly those, without re-appending defaults
    // (e.g. hidden water must NOT be re-added to default `sticks` on reopen).
    const withPartial = new StudioSession();
    await withPartial.openPdbText(SMALL_MIXED_PDB, 'smallmix');
    await withPartial.executeCommand('hide sticks, resn HOH');
    await withPartial.executeCommand('hide cartoon, chain A and name N');
    const saved = JSON.stringify(
      serializeProject(domainOf(withPartial), { profile: withPartial.getView().profile }),
    );
    const restored = new StudioSession();
    await restored.openProjectFile(fileOf('partial.molstudio.json', saved));
    expect(maskOf(restored, 'smallmix', 'sticks')).toEqual(
      [...POLYMER_KEYS, ...SMALL_MIXED_LIG_KEYS, 'B:202:ZN:ZN'].sort(),
    );
    expect(maskOf(restored, 'smallmix', 'cartoon')).toEqual(
      POLYMER_KEYS.filter((key) => key !== 'A:1:ALA:N').sort(),
    );
    expect(maskOf(restored, 'smallmix', 'spheres')).toEqual([]);
  });
});
