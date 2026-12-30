import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { deriveProjection } from '@/stores/derive';
import { REP_KINDS, type DomainState } from '@/domain/state';

function ATOM(serial: number, name: string, resn: string, chain: string, x: number): string {
  const line = Array<string>(80).fill(' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, resn === 'MK1' ? 'HETATM' : 'ATOM  ');
  put(6, String(serial).padStart(5));
  put(12, name.padEnd(4));
  put(17, resn.padStart(3));
  put(21, chain);
  put(22, String(1).padStart(4));
  put(30, x.toFixed(3).padStart(8));
  put(38, '0.000'.padStart(8));
  put(46, '0.000'.padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, name[0].padStart(2));
  return line.join('');
}

const PDB = [
  'HEADER    DISPLAY SEMANTICS FIXTURE',
  ATOM(1, 'N', 'ALA', 'A', 0.0),
  ATOM(2, 'CA', 'ALA', 'A', 1.5),
  ATOM(3, 'C', 'ALA', 'A', 2.5),
  ATOM(4, 'O', 'ALA', 'A', 2.5),
  ATOM(5, 'CB', 'ALA', 'A', 2.0),
  ATOM(6, 'C1', 'MK1', 'B', 3.5),
  ATOM(7, 'O1', 'MK1', 'B', 4.2),
  ATOM(8, 'N1', 'MK1', 'B', 3.8),
  'END',
].join('\n');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function mask(domain: DomainState, kind: (typeof REP_KINDS)[number]): string[] {
  const rec = domain.masks.get('1hsg');
  return rec ? [...rec[kind]].sort() : [];
}

describe('display command mask and color semantics (T07/T08/T09)', () => {
  it('T07: show on the same target twice is idempotent with no duplicate undo entry', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    // Opening a structure shows the cartoon by default; hide it so the first
    // `show` below is a real change.
    await session.executeCommand('hide everything');
    const first = await session.executeCommand('show cartoon, polymer');
    expect(first.status).toBe('ok');
    expect(first.message).toContain('Showed cartoon on 5 atoms');
    const masksAfterFirst = domainOf(session).masks.get('1hsg')!.cartoon.size;
    const undoBefore = session.getView().canUndo;

    const second = await session.executeCommand('show cartoon, polymer');
    expect(second.status).toBe('noop');
    expect(second.message).toBe('No change: cartoon is already shown on the selected atoms.');
    expect(domainOf(session).masks.get('1hsg')!.cartoon.size).toBe(masksAfterFirst);
    expect(masksAfterFirst).toBe(5);
    expect(session.getView().canUndo).toBe(undoBefore);
    // Projection carries a Set, so each atom can only be rendered once.
    const projected = deriveProjection(domainOf(session)).objects[0]!;
    expect(projected.masks.cartoon.size).toBe(5);
    expect(projected.masks.cartoon).toEqual(new Set(mask(domainOf(session), 'cartoon')));
  });

  it('T08: show/hide on overlapping selections computes exact union and difference', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    // Reset PyMOL classified defaults (small <50 atom objects start with cartoon+sticks)
    // so this test exercises show/hide union/difference from an empty mask baseline.
    await session.executeCommand('hide everything');

    await session.executeCommand('show sticks, chain A');
    await session.executeCommand('show spheres, resi 1');
    const d1 = domainOf(session);
    expect(mask(d1, 'sticks')).toHaveLength(5);
    expect(mask(d1, 'spheres')).toHaveLength(8);

    const hideA = await session.executeCommand('hide sticks, chain A');
    expect(hideA.status).toBe('ok');
    expect(mask(domainOf(session), 'sticks')).toEqual([]);
    expect(mask(domainOf(session), 'spheres')).toHaveLength(8);
    // Disjoint selection hide is a noop and preserves other masks.
    const noop = await session.executeCommand('hide sticks, chain B');
    expect(noop.status).toBe('noop');
    expect(mask(domainOf(session), 'spheres')).toHaveLength(8);

    // Surface is a single per-object mask: partial patches are never materialized
    // as separate child selections or extra representation records.
    await session.executeCommand('hide everything');
    await session.executeCommand('show surface, chain A');
    await session.executeCommand('show surface, chain B');
    expect(mask(domainOf(session), 'surface')).toHaveLength(8);
    const proj = deriveProjection(domainOf(session)).objects[0]!;
    expect(proj.masks.surface.size).toBe(8);
    await session.executeCommand('hide surface, chain A');
    expect(domainOf(session).masks.get('1hsg')!.surface).toEqual(
      new Set(['B:1:MK1:C1', 'B:1:MK1:O1', 'B:1:MK1:N1']),
    );

    // show_as replaces other representation kinds only on the target atoms.
    await session.executeCommand('show_as lines, chain A');
    const d2 = domainOf(session);
    expect(mask(d2, 'lines')).toHaveLength(5);
    expect(mask(d2, 'surface')).toEqual(['B:1:MK1:C1', 'B:1:MK1:N1', 'B:1:MK1:O1']);
    expect(mask(d2, 'cartoon')).toEqual([]);
    expect(session.getView().selection.atomCount).toBe(0);
    expect(session.getView().namedSelections).toEqual([]);
  });

  it('T09: color all then a local override keeps the newest color per atom', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const all = await session.executeCommand('color red, all');
    expect(all.status).toBe('ok');
    expect(domainOf(session).colors.get('1hsg')?.size).toBe(8);

    const local = await session.executeCommand('color yellow, chain A');
    expect(local.status).toBe('ok');
    const colors = domainOf(session).colors.get('1hsg')!;
    for (const key of ['A:1:ALA:N', 'A:1:ALA:CA', 'A:1:ALA:C', 'A:1:ALA:O', 'A:1:ALA:CB']) {
      expect(colors.get(key)?.toLowerCase()).toBe('#ffff00');
    }
    for (const key of ['B:1:MK1:C1', 'B:1:MK1:O1', 'B:1:MK1:N1']) {
      expect(colors.get(key)?.toLowerCase()).toBe('#ff0000');
    }
    expect(deriveProjection(domainOf(session)).objects[0]!.colors.get('A:1:ALA:CA')).toBe('#ffff00');

    // A later all-color overrides earlier locals; a subsequent local wins again.
    await session.executeCommand('color blue, all');
    expect(domainOf(session).colors.get('1hsg')!.get('A:1:ALA:CA')?.toLowerCase()).toBe('#0000ff');
    await session.executeCommand('color "#00ff00", chain A and resi 1');
    expect(domainOf(session).colors.get('1hsg')!.get('A:1:ALA:CA')?.toLowerCase()).toBe('#00ff00');
    expect(domainOf(session).colors.get('1hsg')!.get('B:1:MK1:C1')?.toLowerCase()).toBe('#0000ff');

    const same = await session.executeCommand('color "#00ff00", chain A and resi 1');
    expect(same.status).toBe('noop');
  });
});
