import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudioSession } from '@/stores/session';
import { deriveProjection } from '@/stores/derive';
import { REP_KINDS, type DomainState } from '@/domain/state';
import { serializeProject } from '@/persistence/project';

/**
 * Regression tests for the automatic default representation: every ingest path
 * that adds a NEW structure object must show cartoon on its polymer atoms
 * (`show cartoon, polymer`, cartoon only) without an extra click.
 *
 * Removing the auto-show from `applyDefaultCartoon` (or from any ingest path)
 * makes these tests fail.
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

/** 5 polymer atoms (chain A) + 3 ligand atoms (chain B, HETATM). */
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

describe('default cartoon on ingest', () => {
  it('openPdbText shows cartoon on the polymer atoms and nothing else', async () => {
    const session = new StudioSession();
    const outcome = await session.openPdbText(PDB, '1hsg');
    expect(outcome.status).toBe('ok');

    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    // Cartoon only: no sticks/spheres/surface/lines/... anywhere.
    for (const kind of REP_KINDS) {
      if (kind === 'cartoon') continue;
      expect(maskOf(session, '1hsg', kind)).toEqual([]);
    }
    expect(activeReps(session, '1hsg')).toEqual(['cartoon']);

    // The projection the viewer consumes carries exactly the same mask.
    const projected = deriveProjection(domainOf(session)).objects[0]!;
    expect([...projected.masks.cartoon].sort()).toEqual([...POLYMER_KEYS].sort());
    for (const key of LIGAND_KEYS) expect(projected.masks.cartoon.has(key)).toBe(false);
  });

  it('loadFile applies the same default as openPdbText', async () => {
    const session = new StudioSession();
    const outcome = await session.loadFile(fileOf('1hsg.pdb', PDB));
    expect(outcome.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(activeReps(session, '1hsg')).toEqual(['cartoon']);
  });

  it('the `load <url>` command applies the default', async () => {
    vi.stubGlobal('fetch', async () => new Response(PDB, { status: 200, headers: { 'content-type': 'chemical/x-pdb' } }));
    const session = new StudioSession();
    const outcome = await session.executeCommand('load https://example.org/files/1hsg.pdb');
    expect(outcome.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
  });

  it('the `fetch <pdbId>` command applies the default', async () => {
    vi.stubGlobal('fetch', async () => new Response(PDB, { status: 200, headers: { 'content-type': 'chemical/x-pdb' } }));
    const session = new StudioSession();
    const outcome = await session.executeCommand('fetch 1hsg');
    expect(outcome.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
  });

  it('the default cartoon belongs to the load transaction: one undo removes object and cartoon', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    expect(session.getView().canUndo).toBe(true);

    await session.undo();
    expect(session.getView().objects).toHaveLength(0);
    expect(domainOf(session).masks.size).toBe(0);
    expect(session.getView().canRedo).toBe(true);

    await session.redo();
    expect(session.getView().objects).toHaveLength(1);
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
  });

  it('the `load` command default is one undo step as well', async () => {
    vi.stubGlobal('fetch', async () => new Response(PDB, { status: 200, headers: { 'content-type': 'chemical/x-pdb' } }));
    const session = new StudioSession();
    await session.executeCommand('load https://example.org/files/1hsg.pdb');
    expect(domainOf(session).masks.get('1hsg')?.cartoon.size).toBe(POLYMER_KEYS.length);

    await session.undo();
    expect(session.getView().objects).toHaveLength(0);
    expect(domainOf(session).masks.size).toBe(0);
  });

  it('does not fight later commands: `hide everything` stays hidden', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const hidden = await session.executeCommand('hide everything');
    expect(hidden.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([]);
    expect(activeReps(session, '1hsg')).toEqual([]);

    // A later load in the same session must not resurrect the hidden object.
    await session.openPdbText(PDB, 'other');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([]);
    expect(maskOf(session, 'other', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
  });

  it('show/hide on the loaded object still behave as before', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    // Already shown by the default → an explicit `show` is a no-op, not an error.
    const again = await session.executeCommand('show cartoon, polymer');
    expect(again.status).toBe('noop');

    const sticks = await session.executeCommand('show sticks, resn MK1');
    expect(sticks.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'sticks')).toEqual([...LIGAND_KEYS].sort());

    const hidden = await session.executeCommand('hide cartoon, polymer');
    expect(hidden.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([]);
    expect(maskOf(session, '1hsg', 'sticks')).toEqual([...LIGAND_KEYS].sort());

    const shown = await session.executeCommand('show cartoon, chain A');
    expect(shown.status).toBe('ok');
    expect(maskOf(session, '1hsg', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
  });

  it('loading into a session that already has objects leaves them untouched', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, 'first');
    await session.executeCommand('color red, chain A');
    await session.executeCommand('show sticks, resn MK1');
    const before = {
      masks: REP_KINDS.map((kind) => maskOf(session, 'first', kind)),
      colors: [...(domainOf(session).colors.get('first') ?? new Map())].sort(),
    };

    await session.openPdbText(PDB, 'second');

    expect(REP_KINDS.map((kind) => maskOf(session, 'first', kind))).toEqual(before.masks);
    expect([...(domainOf(session).colors.get('first') ?? new Map())].sort()).toEqual(before.colors);
    expect(maskOf(session, 'second', 'cartoon')).toEqual([...POLYMER_KEYS].sort());
    expect(activeReps(session, 'first')).toEqual(['cartoon', 'sticks']);
    expect(activeReps(session, 'second')).toEqual(['cartoon']);
  });

  it('an object without polymer atoms is a no-op and never throws', async () => {
    const session = new StudioSession();
    const outcome = await session.openPdbText(NO_POLYMER_PDB, 'ligand-only');
    expect(outcome.status).toBe('ok');
    expect(session.getView().objects).toHaveLength(1);
    expect(domainOf(session).masks.has('ligandonly')).toBe(false);
    expect(activeReps(session, 'ligandonly')).toEqual([]);
  });

  it('opening a project restores the saved representations exactly (no default added)', async () => {
    const source = new StudioSession();
    await source.openPdbText(PDB, '1hsg');
    await source.executeCommand('hide everything');
    const hiddenProject = JSON.stringify(
      serializeProject(domainOf(source), { profile: source.getView().profile }),
    );

    const reopened = new StudioSession();
    await reopened.openProjectFile(fileOf('hidden.molstudio.json', hiddenProject));
    expect(reopened.getView().objects).toHaveLength(1);
    expect(maskOf(reopened, '1hsg', 'cartoon')).toEqual([]);
    expect(activeReps(reopened, '1hsg')).toEqual([]);

    // A project that does save a cartoon restores exactly the saved atoms.
    const withCartoon = new StudioSession();
    await withCartoon.openPdbText(PDB, '1hsg');
    await withCartoon.executeCommand('hide cartoon, chain A and name N');
    const saved = JSON.stringify(
      serializeProject(domainOf(withCartoon), { profile: withCartoon.getView().profile }),
    );
    const restored = new StudioSession();
    await restored.openProjectFile(fileOf('cartoon.molstudio.json', saved));
    expect(maskOf(restored, '1hsg', 'cartoon')).toEqual(
      POLYMER_KEYS.filter((key) => key !== 'A:1:ALA:N').sort(),
    );
  });
});
