import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { markStructureChanged, type AnalysisResultInternal, type DomainState } from '@/domain/state';

// ---------------------------------------------------------------------------
// A2: the ligand neighbourhood searches the environment inside the reference
// object(s) by default, keeps a same-named atom of another object eligible,
// never re-adds reference atoms on byres expansion, and records every searched
// object (including one that produced no row) as an input of the result.
// ---------------------------------------------------------------------------

function atomLine(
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
  put(0, 'ATOM  ');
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

/** Reference residue (ALA 1) plus one neighbour at 3 Å and one far residue. */
const OBJECT_A = [
  atomLine(1, 'CA', 'ALA', 'A', 1, 0, 0, 0, 'C'),
  atomLine(2, 'CB', 'ALA', 'A', 1, 0, 1, 0, 'C'),
  atomLine(3, 'CA', 'GLY', 'A', 2, 3, 0, 0, 'C'),
  atomLine(4, 'CB', 'GLY', 'A', 2, 3.5, 0, 0, 'C'),
  atomLine(5, 'CA', 'GLY', 'A', 3, 20, 0, 0, 'C'),
].join('\n');

/**
 * Carries the same atom key as object a's reference atom (`A:1:ALA:CA`), 3 Å
 * away from it. Under the old global reference-key exclusion this atom was
 * dropped from the environment.
 */
const OBJECT_B = [
  atomLine(1, 'CA', 'ALA', 'A', 1, 3, 0, 0, 'C'),
  atomLine(2, 'CA', 'GLY', 'A', 2, 30, 0, 0, 'C'),
].join('\n');

/** Far away: searched under `all_objects`, never a hit. */
const OBJECT_C = [atomLine(1, 'CA', 'GLY', 'A', 9, 100, 0, 0, 'C')].join('\n');

const REFERENCE = 'object a and name CA and resi 1';

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function resultOf(session: StudioSession, tool: string): AnalysisResultInternal {
  const result = domainOf(session).results.find((item) => item.tool === tool);
  if (!result) throw new Error(`no ${tool} result`);
  return result;
}

/**
 * Distance recomputed from the two atom ends a row records, so the reported
 * `distance_A` can be audited as one atom pair instead of trusted.
 */
function pairDistance(session: StudioSession, row: AnalysisResultInternal['rows'][number]): number {
  const ends = row.identity!.ends;
  const [from, to] = ends;
  if (!from || !to) throw new Error('row records fewer than two atom ends');
  const objects = domainOf(session).objects;
  const a = objects.find((obj) => obj.id === from.objectId)?.byKey.get(from.key);
  const b = objects.find((obj) => obj.id === to.objectId)?.byKey.get(to.key);
  if (!a || !b) throw new Error('recorded atom end is not in the loaded objects');
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

async function threeObjects(): Promise<StudioSession> {
  const session = new StudioSession();
  await session.openPdbText(OBJECT_A, 'a');
  await session.openPdbText(OBJECT_B, 'b');
  await session.openPdbText(OBJECT_C, 'c');
  return session;
}

describe('pocket scope, identity and inputs (A2)', () => {
  it('searches the reference object only by default and keeps a same-key atom of another object eligible', async () => {
    const session = await threeObjects();

    const scoped = await session.executeCommand(`pocket ${REFERENCE}, 5`);
    expect(scoped.status).toBe('ok');
    expect(scoped.message).toBe('Ligand neighborhood: 2 residues, 3 atoms within 5 Å.');

    const result = resultOf(session, 'pocket');
    expect(result.title).toBe('Ligand neighborhood · 5 Å');
    expect(result.provenance.parameters).toMatchObject({
      cutoff: 5,
      scope: 'reference-objects',
      referenceAtoms: 1,
    });
    // Only the reference object was searched, so only it is an input.
    expect(result.provenance.objectIds).toEqual(['a']);
    expect(result.rows.map((row) => row.values.residue)).toEqual(['ALA 1', 'GLY 2']);

    // byres expands the matched residue but never re-adds the reference atom.
    const alaRow = result.rows[0]!;
    expect([...alaRow.members.get('a')!]).toEqual(['A:1:ALA:CB']);
    expect(alaRow.values).toEqual({ residue: 'ALA 1', chain: 'A', distance: 1, atoms: 1, object: 'a' });
    // Both ends of the reported distance are recorded, so it can be audited.
    expect(alaRow.identity?.ends).toEqual([
      {
        role: 'reference',
        objectId: 'a',
        objectName: 'a',
        key: 'A:1:ALA:CA',
        chain: 'A',
        resi: '1',
        resn: 'ALA',
        name: 'CA',
        altloc: '',
      },
      {
        role: 'environment',
        objectId: 'a',
        objectName: 'a',
        key: 'A:1:ALA:CB',
        chain: 'A',
        resi: '1',
        resn: 'ALA',
        name: 'CB',
        altloc: '',
      },
    ]);
    expect(alaRow.identity?.machine).toEqual({ distance_A: 1, member_atoms: 1 });
    // … and recomputing the pair from the loaded coordinates reproduces it.
    for (const row of result.rows) {
      expect(pairDistance(session, row)).toBeCloseTo(row.identity!.machine.distance_A as number, 6);
    }

    // A narrower default must say so, with the way back to the old behaviour.
    expect(result.warnings.join(' ')).toMatch(/Older MolStudio versions searched all 3 loaded objects/);
    expect(result.warnings.join(' ')).toMatch(/all_objects/);

    // Same keys in another object: eligible, and reported with its own distance.
    const legacy = await session.executeCommand(`pocket ${REFERENCE}, 5, all_objects`);
    expect(legacy.status).toBe('ok');
    const wide = domainOf(session).results.at(-1)!;
    expect(wide.tool).toBe('pocket');
    expect(wide.provenance.parameters.scope).toBe('all-objects');
    expect(wide.provenance.objectIds).toEqual(['a', 'b', 'c']);
    expect(wide.warnings.join(' ')).toMatch(/shared coordinate frame/);

    const bRow = wide.rows.find((row) => row.values.object === 'b');
    expect(bRow).toBeDefined();
    expect(bRow!.values).toEqual({ residue: 'ALA 1', chain: 'A', distance: 3, atoms: 1, object: 'b' });
    // The cross-object pair is recorded as such: reference atom of a, environment
    // atom of b.
    expect(bRow!.identity?.ends).toEqual([
      {
        role: 'reference',
        objectId: 'a',
        objectName: 'a',
        key: 'A:1:ALA:CA',
        chain: 'A',
        resi: '1',
        resn: 'ALA',
        name: 'CA',
        altloc: '',
      },
      {
        role: 'environment',
        objectId: 'b',
        objectName: 'b',
        key: 'A:1:ALA:CA',
        chain: 'A',
        resi: '1',
        resn: 'ALA',
        name: 'CA',
        altloc: '',
      },
    ]);
    // Machine value is the unrounded distance behind the rounded cell.
    expect(bRow!.identity?.machine.distance_A).toBe(3);
    expect(pairDistance(session, bRow!)).toBeCloseTo(3, 6);
  });

  it('records an object that produced no row as an input, so moving it invalidates the result', async () => {
    const session = await threeObjects();
    await session.executeCommand(`pocket ${REFERENCE}, 5`);
    await session.executeCommand(`pocket ${REFERENCE}, 5, all_objects`);

    const [scoped, wide] = domainOf(session).results;
    expect(session.getView().results.map((item) => item.status)).toEqual(['ready', 'ready']);

    // Move object c (searched, zero hits) by replacing its atoms and bumping
    // its revision, exactly like a coordinate edit does.
    const state = domainOf(session);
    const target = state.objects.find((obj) => obj.id === 'c')!;
    target.atoms = target.atoms.map((atom) => ({ ...atom, x: atom.x + 5 }));
    markStructureChanged(state, 'c');

    expect(session.getView().results.map((item) => item.status)).toEqual(['ready', 'stale']);
    expect(scoped!.provenance.objectIds).toEqual(['a']);
    expect(wide!.provenance.objectIds).toContain('c');
  });

  it('treats only the documented keywords as keywords, not inherited object properties', async () => {
    const session = await threeObjects();

    const inherited = await session.executeCommand(`pocket ${REFERENCE}, 5, toString`);
    expect(inherited.status).toBe('error');
    expect(inherited.message).toMatch(/Usage: pocket/);
    expect(domainOf(session).results).toHaveLength(0);

    const engineInherited = await session.executeCommand(`interactions ${REFERENCE}, 5, constructor`);
    expect(engineInherited.status).toBe('error');
    expect(engineInherited.message).toMatch(/Usage: interactions/);
  });
});
