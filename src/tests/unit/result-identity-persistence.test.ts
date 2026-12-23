import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { serializeProject } from '@/persistence/project';
import type { DomainState } from '@/domain/state';

// ---------------------------------------------------------------------------
// Row identity must survive a project save/reopen, so a result opened later
// still exports as reproducible. A malformed identity is dropped instead of
// blocking the project from opening.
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

const PDB = [
  atomLine('HETATM', 1, 'O1', 'LIG', 'L', 1, 0, 'O'),
  atomLine('ATOM  ', 2, 'OD1', 'ASP', 'A', 1, 3.2, 'O'),
].join('\n');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

async function saveAndReopen(
  mutate?: (data: ReturnType<typeof serializeProject>) => void,
): Promise<{ original: DomainState; restored: DomainState }> {
  const session = new StudioSession();
  await session.openPdbText(PDB, 'lig');
  expect((await session.executeCommand('interactions resn LIG, 5')).status).toBe('ok');
  expect((await session.executeCommand('pocket resn LIG, 5')).status).toBe('ok');

  const view = session.getView();
  const data = serializeProject(domainOf(session), {
    profile: view.profile,
    activeResultId: view.activeResultId,
  });
  mutate?.(data);
  const text = JSON.stringify(data);

  const reopened = new StudioSession();
  await reopened.openProjectFile({ name: 'identity.molstudio.json', text: async () => text } as unknown as File);
  return { original: domainOf(session), restored: domainOf(reopened) };
}

describe('result row identity persistence', () => {
  it('round-trips the identity of every row through a saved project', async () => {
    const { original, restored } = await saveAndReopen();

    expect(restored.results).toHaveLength(2);
    restored.results.forEach((result, index) => {
      const source = original.results[index]!;
      expect(result.rows.map((row) => row.identity)).toEqual(source.rows.map((row) => row.identity));
    });

    const interactionRow = restored.results[0]!.rows[0]!;
    expect(interactionRow.identity?.ends.map((end) => end.role)).toEqual(['ligand', 'partner']);
    expect(interactionRow.identity?.machine.distance_A).toBeCloseTo(3.2, 6);
    const pocketRow = restored.results[1]!.rows[0]!;
    // Both ends of the reported distance survive, so the pair stays auditable.
    expect(pocketRow.identity?.ends.map((end) => end.role)).toEqual(['reference', 'environment']);
    expect(pocketRow.identity?.ends[0]).toMatchObject({
      role: 'reference',
      objectId: 'lig',
      key: 'L:1:LIG:O1',
    });
    expect(pocketRow.identity?.ends[1]).toMatchObject({
      role: 'environment',
      objectId: 'lig',
      key: 'A:1:ASP:OD1',
    });
    expect(pocketRow.identity?.incomplete).toBeUndefined();
  });

  it('drops a malformed identity instead of refusing to open the project', async () => {
    const { restored } = await saveAndReopen((data) => {
      const row = data.results[0]!.rows[0] as { identity?: unknown };
      row.identity = { ends: [{ role: 'nowhere', objectId: 'lig' }], machine: { distance_A: 1 } };
    });

    expect(restored.results[0]!.rows[0]!.identity).toBeUndefined();
    // Everything else still loads.
    expect(restored.results[0]!.rows[0]!.values.residue).toBe('ASP 1');
    expect(restored.objects).toHaveLength(1);
  });

  it('keeps a project written before the reference endpoint existed, flagged as incomplete', async () => {
    const { restored } = await saveAndReopen((data) => {
      const row = data.results[1]!.rows[0] as {
        identity?: { ends: { role: string }[]; machine: Record<string, number> };
      };
      const identity = row.identity!;
      row.identity = {
        ...identity,
        ends: identity.ends.filter((end) => end.role === 'environment'),
      };
    });

    const identity = restored.results[1]!.rows[0]!.identity!;
    expect(identity.ends.map((end) => end.role)).toEqual(['environment']);
    expect(identity.incomplete).toContain('missing endpoint: reference');
    // What it does record is still there.
    expect(identity.machine.distance_A).toBeCloseTo(3.2, 6);
  });

  it('never reports an empty or invalid identity as a complete record', async () => {
    const { restored } = await saveAndReopen((data) => {
      const interactionRow = data.results[0]!.rows[0] as { identity?: unknown };
      // Structurally valid, but nothing an audit could use.
      interactionRow.identity = { ends: [], machine: {} };
      const pocketRow = data.results[1]!.rows[0] as { identity?: unknown };
      pocketRow.identity = {
        ends: [
          { role: 'reference', objectId: 'lig', objectName: 'lig', key: 'L:1:LIG:O1', chain: 'L', resi: '1', resn: 'LIG', name: 'O1', altloc: '' },
          { role: 'reference', objectId: 'lig', objectName: 'lig', key: 'L:1:LIG:O1', chain: 'L', resi: '1', resn: 'LIG', name: 'O1', altloc: '' },
          { role: 'environment', objectId: 'lig', objectName: 'lig', key: 'A:1:ASP:OD1', chain: 'A', resi: '1', resn: 'ASP', name: 'OD1', altloc: '' },
        ],
        machine: { distance_A: -1, member_atoms: 1 },
      };
    });

    const interactionIdentity = restored.results[0]!.rows[0]!.identity!;
    expect(interactionIdentity.incomplete).toEqual(
      expect.arrayContaining([
        'missing endpoint: ligand',
        'missing endpoint: partner',
        'missing machine value: distance_A',
      ]),
    );

    const pocketIdentity = restored.results[1]!.rows[0]!.identity!;
    expect(pocketIdentity.incomplete).toEqual(
      expect.arrayContaining([
        'repeated endpoint role: reference',
        'machine value distance_A is not a finite non-negative number',
      ]),
    );
    // The unusable distance is dropped rather than exported as a number.
    expect(pocketIdentity.machine.distance_A).toBeUndefined();
  });
});
