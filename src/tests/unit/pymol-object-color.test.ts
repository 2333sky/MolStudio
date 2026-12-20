import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { deriveOutliner, deriveProjection } from '@/stores/derive';
import type { DomainState } from '@/domain/state';
import { buildDomainFromProject, parseProjectJson, serializeProject } from '@/persistence/project';
import { applySceneToState, snapshotScene } from '@/tools/scenesRun';

function ATOM(serial: number, name: string, resn: string, chain: string, resi: number, x: number): string {
  const line = Array<string>(80).fill(' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, resn === 'MK1' ? 'HETATM' : 'ATOM  ');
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
  put(76, name[0].padStart(2));
  return line.join('');
}

/** Two polymer residues (9 atoms) plus a small ligand (3 atoms): 12 atoms total. */
const PDB = [
  'HEADER    PYMOL OBJECT COLOR FIXTURE',
  ATOM(1, 'N', 'ALA', 'A', 1, 0.0),
  ATOM(2, 'CA', 'ALA', 'A', 1, 1.5),
  ATOM(3, 'C', 'ALA', 'A', 1, 2.5),
  ATOM(4, 'O', 'ALA', 'A', 1, 2.5),
  ATOM(5, 'CB', 'ALA', 'A', 1, 2.0),
  ATOM(6, 'N', 'GLY', 'A', 2, 3.5),
  ATOM(7, 'CA', 'GLY', 'A', 2, 4.5),
  ATOM(8, 'C', 'GLY', 'A', 2, 5.5),
  ATOM(9, 'O', 'GLY', 'A', 2, 5.5),
  ATOM(10, 'C1', 'MK1', 'B', 3, 6.5),
  ATOM(11, 'O1', 'MK1', 'B', 3, 7.2),
  ATOM(12, 'N1', 'MK1', 'B', 3, 6.8),
  'END',
].join('\n');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function objectColorOf(session: StudioSession): string | undefined {
  return domainOf(session).objectColors.get('1hsg');
}

function atomColorsOf(session: StudioSession): Set<string> {
  return new Set(domainOf(session).colors.get('1hsg')?.values() ?? []);
}

describe('PyMOL object-level color (CObject::Color)', () => {
  it('set_object_color writes only the object layer and clears it again', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const set = await session.executeCommand('set_object_color 1hsg, red');
    expect(set.status).toBe('ok');
    expect(objectColorOf(session)).toBe('#ff0000');
    expect(atomColorsOf(session).size).toBe(0);

    expect((await session.executeCommand('set_object_color 1hsg, red')).status).toBe('noop');

    const cleared = await session.executeCommand('set_object_color 1hsg, none');
    expect(cleared.status).toBe('ok');
    expect(objectColorOf(session)).toBeUndefined();

    const missing = await session.executeCommand('set_object_color nope, red');
    expect(missing.status).toBe('error');
  });

  it('color <name>, <object> writes both layers while flags=1 writes only the object layer', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const both = await session.executeCommand('color red, 1hsg');
    expect(both.status).toBe('ok');
    expect(atomColorsOf(session)).toEqual(new Set(['#ff0000']));
    expect(objectColorOf(session)).toBe('#ff0000');

    const objectOnly = await session.executeCommand('color blue, 1hsg, 0, 1');
    expect(objectOnly.status).toBe('ok');
    expect(objectColorOf(session)).toBe('#0000ff');
    // The atom layer keeps the previous red.
    expect(atomColorsOf(session)).toEqual(new Set(['#ff0000']));
  });

  it('never sets the object color for a selection expression', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const outcome = await session.executeCommand('color red, chain A');
    expect(outcome.status).toBe('ok');
    expect(objectColorOf(session)).toBeUndefined();
    expect(domainOf(session).colors.get('1hsg')?.size).toBe(9);
  });

  it('reaches the outliner row and the viewer projection', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('color red, resi 1');
    await session.executeCommand('set_object_color 1hsg, blue');

    const row = deriveOutliner(domainOf(session)).find((item) => item.id === 'obj:1hsg');
    expect(row?.objectColor).toBe('#0000ff');
    expect(row?.color).toBe('#ff0000');
    expect(row?.colorMixed).toBe(true);

    const projected = deriveProjection(domainOf(session)).objects[0];
    expect(projected?.objectColor).toBe('#0000ff');
  });

  it('shows the object color on the row when no atom is colored', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('set_object_color 1hsg, blue');

    const row = deriveOutliner(domainOf(session)).find((item) => item.id === 'obj:1hsg');
    expect(row?.color).toBe('#0000ff');
    expect(row?.colorMixed).toBe(false);
  });

  it('survives a project round-trip', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('set_object_color 1hsg, red');

    const text = JSON.stringify(
      serializeProject(domainOf(session), { profile: session.getView().profile, camera: null }),
    );
    const parsed = parseProjectJson(text);
    expect(parsed.objects[0]!.objectColor).toBe('#ff0000');

    const restored = buildDomainFromProject(parsed, domainOf(session).objects).state;
    expect(restored.objectColors.get('1hsg')).toBe('#ff0000');

    // A project written before object colors existed still loads.
    const legacy = JSON.parse(text) as { objects: Record<string, unknown>[] };
    delete legacy.objects[0]!.objectColor;
    expect(buildDomainFromProject(parseProjectJson(JSON.stringify(legacy)), domainOf(session).objects)
      .state.objectColors.size).toBe(0);
  });

  it('is captured and recalled by scenes', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('set_object_color 1hsg, red');

    const scene = snapshotScene(domainOf(session), 'colored', null);
    expect(scene.objects['1hsg']?.objectColor).toBe('#ff0000');

    await session.executeCommand('set_object_color 1hsg, none');
    expect(objectColorOf(session)).toBeUndefined();

    applySceneToState(domainOf(session), scene);
    expect(objectColorOf(session)).toBe('#ff0000');
  });
});
