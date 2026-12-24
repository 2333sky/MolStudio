import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { serializeProject } from '@/persistence/project';
import type { DomainState } from '@/domain/state';

// ---------------------------------------------------------------------------
// Review: a result must record the selections it was computed from (object ids
// + atom keys, plus the expression when one was given) — not only the atoms
// that happened to produce a row — and that snapshot must survive a project
// reopen. Two different ligand selections must stay distinguishable, and a
// zero-hit result must record what it screened.
// ---------------------------------------------------------------------------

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
  put(38, '   0.000');
  put(46, '   0.000');
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, elem.padStart(2));
  return line.join('');
}

/** Two ligand atoms; only O1 can contact the nearby ASP OD1. */
const PDB = [
  atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, 0, 'O'),
  atomLine('HETATM', 2, 'C1', 'LIG', 'L', 1, 1.2, 'C'),
  atomLine('ATOM  ', 3, 'OD1', 'ASP', 'A', 1, 3.2, 'O'),
  atomLine('ATOM  ', 4, 'CA', 'ALA', 'A', 2, 30, 'C'),
].join('\n');

const BOTH_LIGAND_ATOMS = ['L:1:LIG:C1', 'L:1:LIG:O1'];

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

async function loadedSession(): Promise<StudioSession> {
  const session = new StudioSession();
  await session.openPdbText(PDB, 'lig');
  return session;
}

describe('analysis input selection snapshots', () => {
  it('records every selected atom, not only the ones that produced a row', async () => {
    const session = await loadedSession();
    expect((await session.executeCommand('pocket resn LIG, 5')).status).toBe('ok');
    expect((await session.executeCommand('interactions resn LIG, 5, engine=geometric')).status).toBe('ok');

    const [pocket, interactions] = domainOf(session).results;
    expect(pocket!.provenance.inputSelections).toEqual([
      { role: 'reference', expression: 'resn LIG', atoms: { lig: BOTH_LIGAND_ATOMS } },
    ]);
    expect(interactions!.provenance.inputSelections).toEqual([
      { role: 'ligand', expression: 'resn LIG', atoms: { lig: BOTH_LIGAND_ATOMS } },
    ]);

    // The rows only ever name the contacting ligand atom; the snapshot keeps
    // the whole selection, so a non-contacting atom is not lost.
    const named = new Set<string>();
    for (const row of interactions!.rows) {
      for (const keys of row.members.values()) for (const key of keys) named.add(key);
    }
    expect(named.has('L:1:LIG:O1')).toBe(true);
    expect(named.has('L:1:LIG:C1')).toBe(false);
    expect(interactions!.provenance.inputSelections![0]!.atoms.lig).toContain('L:1:LIG:C1');
  });

  it('tells two different ligand selections apart, including a zero-hit one', async () => {
    const session = await loadedSession();
    expect((await session.executeCommand('interactions resn LIG and name O1, 5, engine=geometric')).status).toBe('ok');
    expect((await session.executeCommand('interactions resn LIG and name C1, 5, engine=geometric')).status).toBe('ok');

    const [contacting, zeroHit] = domainOf(session).results;
    expect(contacting!.provenance.inputSelections).toEqual([
      { role: 'ligand', expression: 'resn LIG and name O1', atoms: { lig: ['L:1:LIG:O1'] } },
    ]);
    expect(zeroHit!.provenance.inputSelections).toEqual([
      { role: 'ligand', expression: 'resn LIG and name C1', atoms: { lig: ['L:1:LIG:C1'] } },
    ]);
    expect(contacting!.rows).toHaveLength(1);
    // A negative result is still a computation of that selection.
    expect(zeroHit!.rows).toHaveLength(0);
    expect(zeroHit!.provenance.objectIds).toEqual(['lig']);
    expect(zeroHit!.provenance.parameters.ligandAtoms).toBe(1);
  });

  it('keeps the snapshot of a zero-hit pocket result', async () => {
    const session = await loadedSession();
    expect((await session.executeCommand('pocket resn LIG, 1')).status).toBe('ok');

    const result = domainOf(session).results[0]!;
    expect(result.rows).toHaveLength(0);
    expect(result.provenance.inputSelections).toEqual([
      { role: 'reference', expression: 'resn LIG', atoms: { lig: BOTH_LIGAND_ATOMS } },
    ]);
    expect(result.provenance.objectIds).toEqual(['lig']);
  });

  it('survives a project save and reopen', async () => {
    const session = await loadedSession();
    expect((await session.executeCommand('pocket resn LIG, 5')).status).toBe('ok');
    expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');

    const view = session.getView();
    const data = serializeProject(domainOf(session), {
      profile: view.profile,
      activeResultId: view.activeResultId,
    });
    const text = JSON.stringify(data);

    const reopened = new StudioSession();
    await reopened.openProjectFile({
      name: 'snapshots.molstudio.json',
      text: async () => text,
    } as unknown as File);

    const original = domainOf(session).results;
    const restored = domainOf(reopened).results;
    expect(restored).toHaveLength(2);
    restored.forEach((result, index) => {
      expect(result.provenance.inputSelections).toEqual(original[index]!.provenance.inputSelections);
      expect(result.provenance.inputSources).toEqual(original[index]!.provenance.inputSources);
    });
    // Computation-time source metadata, not whatever is loaded now.
    expect(restored[0]!.provenance.inputSources?.lig).toMatchObject({ name: 'lig', atomCount: 4 });
  });
});
