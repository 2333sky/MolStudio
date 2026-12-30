import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import { getCommandSpec } from '@/commands/registry';
import { selectionSize } from '@/domain/atoms';
import type { DomainState } from '@/domain/state';

function ATOM(
  serial: number,
  name: string,
  resn: string,
  chain: string,
  x: number,
  y = 0,
  z = 0,
): string {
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
  put(38, y.toFixed(3).padStart(8));
  put(46, z.toFixed(3).padStart(8));
  put(54, '  1.00');
  put(60, ' 20.00');
  put(76, name[0].padStart(2));
  return line.join('');
}

const PDB = [
  'HEADER    NATIVE COMMAND FIXTURE',
  ATOM(1, 'N', 'ALA', 'A', 0.0),
  ATOM(2, 'CA', 'ALA', 'A', 1.5),
  ATOM(3, 'C', 'ALA', 'A', 2.5),
  ATOM(4, 'O', 'ALA', 'A', 2.5, 1.2),
  ATOM(5, 'CB', 'ALA', 'A', 2.0, 1.0),
  ATOM(6, 'C1', 'MK1', 'B', 3.5, 1.0),
  ATOM(7, 'O1', 'MK1', 'B', 4.2, 1.6),
  ATOM(8, 'N1', 'MK1', 'B', 3.8, 0.2),
  'END',
].join('\n');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

describe('bg (PyMOL alias of bg_color)', () => {
  it('is registered with the bg_color handler and its own usage string', () => {
    const alias = getCommandSpec('bg');
    const original = getCommandSpec('bg_color');
    expect(alias).toBeDefined();
    expect(original).toBeDefined();
    // Same handler object: identical argument forms, no-op detection and errors.
    expect(alias!.handler).toBe(original!.handler);
    expect(alias!.usage).toBe('bg <white|color>');
    expect(alias!.phase).toBe('p0');
  });

  it('sets the background exactly like bg_color (hex, palette, legacy dark, no-op)', async () => {
    const session = new StudioSession();
    expect(session.getView().lighting.background).toBe('white');

    const toHex = await session.executeCommand('bg "#e2e8f0"');
    expect(toHex.status).toBe('ok');
    expect(session.getView().lighting.background).toBe('#e2e8f0');

    const palette = await session.executeCommand('bg teal');
    expect(palette.status).toBe('ok');
    expect(session.getView().lighting.background).toBe(
      domainOf(session).lighting.background,
    );

    const legacy = await session.executeCommand('bg dark');
    expect(legacy).toMatchObject({ status: 'ok', message: 'Background set to white.' });
    expect(session.getView().lighting.background).toBe('white');

    const already = await session.executeCommand('bg white');
    expect(already.status).toBe('noop');
    expect(already.message).toBe('Background is already white.');
  });

  it('reports the same errors as bg_color and commits nothing', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const unknownViaBg = await session.executeCommand('bg notacolor');
    const unknownViaBgColor = await session.executeCommand('bg_color notacolor');
    expect(unknownViaBg.status).toBe('error');
    expect(unknownViaBg.message).toBe(unknownViaBgColor.message);
    expect(unknownViaBg.message).toBe(
      "Unknown background color 'notacolor'. Use white, a palette name or #rrggbb.",
    );

    const tooManyViaBg = await session.executeCommand('bg white, red');
    const tooManyViaBgColor = await session.executeCommand('bg_color white, red');
    expect(tooManyViaBg.status).toBe('error');
    expect(tooManyViaBg.message).toBe(tooManyViaBgColor.message);
    expect(tooManyViaBg.message).toBe('Usage: bg_color <white|color>');

    const noArgs = await session.executeCommand('bg');
    expect(noArgs.status).toBe('error');
    expect(noArgs.message).toBe('Usage: bg_color <white|color>');

    expect(session.getView().lighting.background).toBe('white');
    expect(session.getView().scriptLines).toEqual([]);
  });
});

describe('copy', () => {
  it('creates an identical object with its own display state', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    // Clear default sticks (small <50 atom objects include polymer sticks by default)
    // before explicitly showing sticks on MK1 only.
    await session.executeCommand('hide sticks');
    await session.executeCommand('show sticks, resn MK1');
    await session.executeCommand('color yellow, resn MK1');
    await session.executeCommand('set cartoon_color, red, resn MK1');
    await session.executeCommand('label resn MK1, resn+resi');

    const outcome = await session.executeCommand('copy mk1copy, 1hsg');
    expect(outcome.status).toBe('ok');
    expect(outcome.message).toBe("Copied object '1hsg' to 'mk1copy' (8 atoms).");

    const domain = domainOf(session);
    expect(domain.objects.map((obj) => obj.name)).toEqual(['1hsg', 'mk1copy']);
    const source = domain.objects[0]!;
    const copy = domain.objects[1]!;
    expect(copy.id).not.toBe(source.id);
    expect(copy.atoms).toHaveLength(source.atoms.length);
    expect(copy.chains).toEqual(source.chains);
    expect(copy.byKey.size).toBe(source.byKey.size);
    expect(domain.objectVisible.get(copy.id)).toBe(true);

    // Representations, atom colors, <rep>_color overrides and labels are copied.
    expect([...domain.masks.get(copy.id)!.sticks]).toEqual([...domain.masks.get(source.id)!.sticks]);
    expect([...domain.colors.get(copy.id)!]).toEqual([...domain.colors.get(source.id)!]);
    expect([...domain.repColors.get(copy.id)!.get('cartoon')!]).toEqual(
      [...domain.repColors.get(source.id)!.get('cartoon')!],
    );
    expect([...domain.labels.get(copy.id)!]).toEqual([...domain.labels.get(source.id)!]);

    // The two objects are independent afterwards.
    await session.executeCommand('hide sticks, mk1copy');
    await session.executeCommand('color blue, mk1copy');
    const after = domainOf(session);
    expect(after.masks.get(copy.id)!.sticks.size).toBe(0);
    expect(after.masks.get(source.id)!.sticks.size).toBe(3);
    expect(after.colors.get(source.id)!.get('B:1:MK1:C1')).toBe('#ffff00');
    expect(after.colors.get(copy.id)!.get('B:1:MK1:C1')).toBe('#0000ff');

    // Undoing the two edits and then the copy restores the original session.
    await session.undo();
    await session.undo();
    await session.undo();
    expect(domainOf(session).objects.map((obj) => obj.name)).toEqual(['1hsg']);
  });

  it('keeps a superposed transform on the copy without sharing it', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.openPdbText(PDB, '1ubq');
    const superposed = await session.executeCommand('superpose 1ubq, 1hsg');
    expect(superposed.status).toBe('ok');

    const copy = await session.executeCommand('copy ubq_copy, 1ubq');
    expect(copy.status).toBe('ok');

    const domain = domainOf(session);
    const source = domain.objects.find((obj) => obj.name === '1ubq')!;
    const duplicate = domain.objects.find((obj) => obj.name === 'ubq_copy')!;
    expect(source.superpose).toBeDefined();
    expect(duplicate.superpose).toBeDefined();
    expect(duplicate.superpose!.transform.rotation).toEqual(source.superpose!.transform.rotation);
    expect(duplicate.superpose!.transform.translation).toEqual(source.superpose!.transform.translation);
    // Independent arrays: editing one never mutates the other.
    expect(duplicate.superpose!.transform.rotation).not.toBe(source.superpose!.transform.rotation);
    expect(duplicate.superpose!.transform.translation).not.toBe(source.superpose!.transform.translation);
  });

  it('accepts the trailing zoom flag and rejects everything else', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const zoomed = await session.executeCommand('copy first, 1hsg, 1');
    expect(zoomed.status).toBe('ok');
    const notZoomed = await session.executeCommand('copy second, 1hsg, 0');
    expect(notZoomed.status).toBe('ok');
    const wordFlag = await session.executeCommand('copy third, 1hsg, on');
    expect(wordFlag.status).toBe('ok');

    const bad = await session.executeCommand('copy fourth, 1hsg, maybe');
    expect(bad.status).toBe('error');
    expect(bad.message).toBe("copy: the zoom flag must be 0 or 1 (got 'maybe').");
    expect(domainOf(session).objects.map((obj) => obj.name)).toEqual([
      '1hsg',
      'first',
      'second',
      'third',
    ]);
  });

  it('rejects unknown sources, duplicate names, invalid names and bad arity', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const unknown = await session.executeCommand('copy x, nope');
    expect(unknown.status).toBe('error');
    expect(unknown.message).toBe("copy: object 'nope' not found.");

    const clash = await session.executeCommand('copy 1hsg, 1hsg');
    expect(clash.status).toBe('error');
    expect(clash.message).toBe("copy: an object named '1hsg' already exists.");

    const invalid = await session.executeCommand('copy "bad name", 1hsg');
    expect(invalid.status).toBe('error');
    expect(invalid.message).toContain("copy: invalid name 'bad name'.");

    const arity = await session.executeCommand('copy onlyone');
    expect(arity.status).toBe('error');
    expect(arity.message).toBe('Usage: copy <target>, <source>[, zoom]');

    expect(domainOf(session).objects).toHaveLength(1);
  });
});

describe('delete all', () => {
  it('removes every object, selection, measurement and result but keeps settings', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');
    await session.executeCommand('select ligand, resn MK1');
    await session.executeCommand('select pocket, byres (polymer within 5 of ligand)');
    await session.executeCommand('distance d1, resi 1 and name CA, resi 1 and name CB');
    await session.executeCommand('set stick_radius, 0.3');
    await session.executeCommand('set_color brand, [0.2, 0.4, 0.9]');
    await session.executeCommand('scene store, before');
    await session.executeCommand('select resn MK1');

    const before = domainOf(session);
    expect(before.objects).toHaveLength(1);
    expect(before.selections).toHaveLength(2);
    expect(before.measurements).toHaveLength(1);
    expect(before.results.length).toBeGreaterThan(0);
    expect(selectionSize(before.currentSelection)).toBe(3);

    const outcome = await session.executeCommand('delete all');
    expect(outcome.status).toBe('ok');
    expect(outcome.message).toBe(
      'Deleted 1 object, 2 named selections, 1 measurement and 1 result.',
    );

    const after = domainOf(session);
    expect(after.objects).toEqual([]);
    expect(after.selections).toEqual([]);
    expect(after.measurements).toEqual([]);
    expect(after.overlays).toEqual([]);
    expect(after.results).toEqual([]);
    expect(after.masks.size).toBe(0);
    expect(after.colors.size).toBe(0);
    expect(after.labels.size).toBe(0);
    expect(after.objectVisible.size).toBe(0);
    expect(selectionSize(after.currentSelection)).toBe(0);
    // Settings, custom colors and stored scenes survive.
    expect(after.stickRadius).toBe(0.3);
    expect(after.customColors.get('brand')).toBe('#3366e6');
    expect(after.scenes.map((scene) => scene.name)).toEqual(['before']);
    expect(session.getView().objects).toEqual([]);

    // A single undo brings the whole session back.
    await session.undo();
    const restored = domainOf(session);
    expect(restored.objects).toHaveLength(1);
    expect(restored.selections.map((sel) => sel.name)).toEqual(['ligand', 'pocket']);
    expect(restored.measurements).toHaveLength(1);
  });

  it('is a no-op on an empty session and still deletes a single object', async () => {
    const session = new StudioSession();
    const empty = await session.executeCommand('delete all');
    expect(empty.status).toBe('noop');
    expect(empty.message).toBe('Nothing to delete: the session is already empty.');

    await session.openPdbText(PDB, '1hsg');
    await session.openPdbText(PDB, '1ubq');
    const single = await session.executeCommand('delete 1ubq');
    expect(single.status).toBe('ok');
    expect(domainOf(session).objects.map((obj) => obj.name)).toEqual(['1hsg']);

    const rest = await session.executeCommand('delete all');
    expect(rest.status).toBe('ok');
    expect(domainOf(session).objects).toEqual([]);
  });

  it('prefers an object literally named "all" over the keyword', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, 'all');
    await session.openPdbText(PDB, '1ubq');

    const outcome = await session.executeCommand('delete all');
    expect(outcome.status).toBe('ok');
    expect(outcome.message).toBe("Deleted object 'all' (8 atoms).");
    expect(domainOf(session).objects.map((obj) => obj.name)).toEqual(['1ubq']);
  });
});
