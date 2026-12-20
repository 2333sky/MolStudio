import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { deriveProjection } from '@/stores/derive';
import { REP_KINDS, type DomainState } from '@/domain/state';
import type { RepKind } from '@/domain/types';
import { parseProjectJson, serializeProject } from '@/persistence/project';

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
  'HEADER    PYMOL REPRESENTATION FIXTURE',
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

const NEW_REPS: RepKind[] = ['ribbon', 'labels', 'dots', 'mesh'];

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function maskOf(session: StudioSession, kind: RepKind, objectId = '1hsg'): Set<string> {
  return new Set(domainOf(session).masks.get(objectId)?.[kind] ?? []);
}

function repColorKeys(session: StudioSession, kind: RepKind, objectId = '1hsg'): string[] {
  const map = domainOf(session).repColors.get(objectId)?.get(kind);
  return map ? [...map.keys()].sort() : [];
}

describe('PyMOL representations: ribbon / labels / dots / mesh', () => {
  it('show <rep> writes the mask, hide <rep> removes it, and the projection carries it', async () => {
    for (const kind of NEW_REPS) {
      const session = new StudioSession();
      await session.openPdbText(PDB, '1hsg');

      const shown = await session.executeCommand(`show ${kind}, chain A`);
      expect(shown.status).toBe('ok');
      expect(shown.message).toContain(`Showed ${kind} on 9 atoms`);
      expect(maskOf(session, kind).size).toBe(9);

      const projected = deriveProjection(domainOf(session)).objects[0]!;
      expect(projected.masks[kind] ?? new Set<string>()).toEqual(maskOf(session, kind));

      // Idempotent: a second show on the same atoms is a no-op.
      const again = await session.executeCommand(`show ${kind}, chain A`);
      expect(again.status).toBe('noop');
      expect(maskOf(session, kind).size).toBe(9);

      const hidden = await session.executeCommand(`hide ${kind}, resi 1`);
      expect(hidden.status).toBe('ok');
      expect(maskOf(session, kind).size).toBe(4);

      const nothing = await session.executeCommand(`hide ${kind}`);
      expect(nothing.status).toBe('ok');
      expect(maskOf(session, kind).size).toBe(0);
    }
  });

  it('as / show_as replace every other representation on the selected atoms', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('show cartoon');
    await session.executeCommand('show sticks');

    const asMesh = await session.executeCommand('as mesh, resi 1-2');
    expect(asMesh.status).toBe('ok');
    expect(maskOf(session, 'mesh').size).toBe(9);
    expect(maskOf(session, 'cartoon').size).toBe(3);
    expect(maskOf(session, 'sticks').size).toBe(3);

    const showAsDots = await session.executeCommand('show_as dots, resi 1-2');
    expect(showAsDots.status).toBe('ok');
    expect(maskOf(session, 'dots').size).toBe(9);
    // Only the selected atoms are replaced: the ligand keeps cartoon/sticks.
    expect(maskOf(session, 'mesh').size).toBe(0);
    expect(maskOf(session, 'cartoon').size).toBe(3);
    expect(maskOf(session, 'sticks').size).toBe(3);

    const showAsRibbon = await session.executeCommand('as ribbon');
    expect(showAsRibbon.status).toBe('ok');
    expect(maskOf(session, 'ribbon').size).toBe(12);
    expect(maskOf(session, 'dots').size).toBe(0);
    expect(maskOf(session, 'mesh').size).toBe(0);
    expect(maskOf(session, 'cartoon').size).toBe(0);
    expect(maskOf(session, 'sticks').size).toBe(0);
  });

  it('hide everything clears every representation mask, including the new kinds', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    for (const kind of REP_KINDS) await session.executeCommand(`show ${kind}`);

    const hidden = await session.executeCommand('hide everything');
    expect(hidden.status).toBe('ok');
    for (const kind of REP_KINDS) expect(maskOf(session, kind).size).toBe(0);
  });

  it('label shows the labels representation and hide labels keeps the text', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    // `name` is an atom-level field, so every chain A atom gets its own label.
    const labeled = await session.executeCommand('label chain A, name');
    expect(labeled.status).toBe('ok');
    expect(maskOf(session, 'labels').size).toBe(9);
    expect(domainOf(session).labels.get('1hsg')?.size).toBe(9);

    const hidden = await session.executeCommand('hide labels, resi 1');
    expect(hidden.status).toBe('ok');
    expect(maskOf(session, 'labels').size).toBe(4);
    // Text survives: only the representation is hidden, like PyMOL.
    expect(domainOf(session).labels.get('1hsg')?.size).toBe(9);

    const reshown = await session.executeCommand('show labels, resi 1');
    expect(reshown.status).toBe('ok');
    expect(maskOf(session, 'labels').size).toBe(9);

    const cleared = await session.executeCommand('label chain A, ""');
    expect(cleared.status).toBe('ok');
    expect(maskOf(session, 'labels').size).toBe(0);
    expect(domainOf(session).labels.get('1hsg')).toBeUndefined();
  });

  it('set / unset accept the PyMOL <rep>_color settings for the new representations', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    for (const [kind, setting] of [
      ['ribbon', 'ribbon_color'],
      ['labels', 'label_color'],
      ['dots', 'dot_color'],
      ['mesh', 'mesh_color'],
    ] as const) {
      const applied = await session.executeCommand(`set ${setting}, red, chain A`);
      expect(applied.status).toBe('ok');
      expect(repColorKeys(session, kind)).toHaveLength(9);

      const cleared = await session.executeCommand(`unset ${setting}, chain A`);
      expect(cleared.status).toBe('ok');
      expect(repColorKeys(session, kind)).toHaveLength(0);
    }

    // `-1` means "follow atom colors" and is not an unknown color.
    await session.executeCommand('set dot_color, -1, chain A');
    expect(repColorKeys(session, 'dots')).toHaveLength(0);
  });

  it('undo / redo restore the new representation masks', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    await session.executeCommand('show ribbon, chain A');
    await session.executeCommand('show dots, chain B');
    expect(maskOf(session, 'ribbon').size).toBe(9);
    expect(maskOf(session, 'dots').size).toBe(3);

    await session.undo();
    expect(maskOf(session, 'dots').size).toBe(0);
    expect(maskOf(session, 'ribbon').size).toBe(9);

    await session.undo();
    expect(maskOf(session, 'ribbon').size).toBe(0);

    await session.redo();
    await session.redo();
    expect(maskOf(session, 'ribbon').size).toBe(9);
    expect(maskOf(session, 'dots').size).toBe(3);
  });

  it('project files round-trip the new masks and overrides, and old files still parse', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('show ribbon, chain A');
    await session.executeCommand('show dots, chain B');
    await session.executeCommand('show mesh, resi 1-2');
    await session.executeCommand('show labels, chain A');
    await session.executeCommand('set mesh_color, red, chain A');

    const text = JSON.stringify(
      serializeProject(domainOf(session), { profile: session.getView().profile, camera: null }),
    );
    const parsed = parseProjectJson(text);
    const object = parsed.objects[0]!;
    expect(object.masks.ribbon).toHaveLength(9);
    expect(object.masks.dots).toHaveLength(3);
    expect(object.masks.mesh).toHaveLength(9);
    expect(object.masks.labels).toHaveLength(9);
    expect(Object.keys(object.repColors ?? {})).toContain('mesh');
    expect(Object.keys(object.repColors?.mesh ?? {})).toHaveLength(9);

    // A project written before these representations existed must still load.
    const legacy = JSON.parse(text) as Record<string, unknown>;
    const legacyObjects = legacy.objects as Record<string, unknown>[];
    legacyObjects[0] = { ...legacyObjects[0], masks: { cartoon: [], sticks: [] } };
    const legacyParsed = parseProjectJson(JSON.stringify(legacy));
    expect(legacyParsed.objects[0]!.masks.ribbon).toBeUndefined();
  });

  it('scenes capture, recall and export/import the new representation masks', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('show ribbon, chain A');
    await session.executeCommand('show dots, chain B');
    await session.executeCommand('show mesh, resi 1-2');
    await session.executeCommand('show labels, chain A');
    const sceneId = await session.captureScene('reps');

    await session.executeCommand('hide everything');
    expect(maskOf(session, 'ribbon').size).toBe(0);

    await session.recallScene(sceneId);
    expect(maskOf(session, 'ribbon').size).toBe(9);
    expect(maskOf(session, 'dots').size).toBe(3);
    expect(maskOf(session, 'mesh').size).toBe(9);
    expect(maskOf(session, 'labels').size).toBe(9);

    const file = session.exportSceneFile(sceneId);
    expect(JSON.parse(file).scene.objects['1hsg'].masks.mesh).toHaveLength(9);
    await session.deleteScene(sceneId);
    const importedId = await session.importSceneFile(file);
    await session.executeCommand('hide everything');
    await session.recallScene(importedId);
    expect(maskOf(session, 'ribbon').size).toBe(9);
    expect(maskOf(session, 'mesh').size).toBe(9);
    expect(maskOf(session, 'labels').size).toBe(9);
  });

  it('rejects an unknown representation and lists the supported ones', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    const outcome = await session.executeCommand('show bananas');
    expect(outcome.status).toBe('error');
    expect(outcome.message).toContain('ribbon, labels, dots, mesh');
  });
});
