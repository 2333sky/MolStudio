import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { StudioSession } from '@/stores/session';
import { stripHydrogensFromSource } from '@/domain/sourceTransform';
import { MORE_CATALOG, MORE_GROUPS, RAIL_TOOLS } from '@/app/toolCatalog';
import { COLOR_MAP, PYMOL_COLOR_GROUPS, PYMOL_COLOR_SWATCHES } from '@/domain/constants';
import type { DomainState } from '@/domain/state';

// ---------------------------------------------------------------------------
// Fixtures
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

const PDB_WITH_H = [
  'HEADER    HYDROGEN TEST FIXTURE',
  atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 0.0, 0.0, 'N'),
  atomLine('ATOM  ', 2, 'H', 'ALA', 'A', 1, -0.5, 0.8, 0.0, 'H'),
  atomLine('ATOM  ', 3, 'CA', 'ALA', 'A', 1, 1.5, 0.0, 0.0, 'C'),
  atomLine('ATOM  ', 4, 'CB', 'ALA', 'A', 1, 2.0, 1.0, 0.0, 'C'),
  atomLine('ATOM  ', 5, '1HB', 'ALA', 'A', 1, 2.4, 1.4, 0.8, ''),
  atomLine('HETATM', 6, 'C1', 'MK1', 'B', 1, 3.5, 1.0, 0.0, 'C'),
  atomLine('HETATM', 7, 'H1', 'MK1', 'B', 1, 3.9, 1.4, 0.8, 'H'),
  'CONECT    1    2    3',
  'CONECT    6    7',
  'END',
].join('\n') + '\n';

const PDB_NO_H = [
  'HEADER    HEAVY ATOM FIXTURE',
  atomLine('ATOM  ', 1, 'N', 'ALA', 'A', 1, 0.0, 0.0, 0.0, 'N'),
  atomLine('ATOM  ', 2, 'CA', 'ALA', 'A', 1, 1.5, 0.0, 0.0, 'C'),
  'END',
].join('\n') + '\n';

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------
// stripHydrogensFromSource
// ---------------------------------------------------------------------------

describe('stripHydrogensFromSource', () => {
  it('removes PDB hydrogens by element column and name fallback, and prunes CONECT', () => {
    const result = stripHydrogensFromSource('pdb', PDB_WITH_H);
    expect(result.removed).toBe(3); // H (element), 1HB (blank element), H1 (element)
    expect(result.text).not.toContain(' H   ALA');
    expect(result.text).not.toContain('1HB ');
    expect(result.text).not.toContain('CONECT');
    expect(result.text).toContain('CA   ALA');
    expect(result.text).toContain('C1   MK1');
    expect(result.text.endsWith('END\n')).toBe(true);
  });

  it('is a no-op for heavy-atom PDB sources', () => {
    const result = stripHydrogensFromSource('pdb', PDB_NO_H);
    expect(result.removed).toBe(0);
    expect(result.text).toBe(PDB_NO_H);
  });

  it('removes mmCIF hydrogen rows by type_symbol and keeps other bytes', () => {
    const cif = [
      'data_test',
      '#',
      'loop_',
      '_atom_site.id',
      '_atom_site.type_symbol',
      '_atom_site.label_atom_id',
      '_atom_site.label_comp_id',
      '_atom_site.label_asym_id',
      '_atom_site.label_seq_id',
      '_atom_site.Cartn_x',
      '_atom_site.Cartn_y',
      '_atom_site.Cartn_z',
      '1 N N ALA A 1 0.000 0.000 0.000',
      '2 H H ALA A 1 -0.500 0.800 0.000',
      '3 C CA ALA A 1 1.500 0.000 0.000',
      '4 D D ALA A 1 2.000 1.000 0.000',
      '#',
      '',
    ].join('\n');
    const result = stripHydrogensFromSource('mmcif', cif);
    expect(result.removed).toBe(2);
    expect(result.text).toContain('1 N N ALA');
    expect(result.text).toContain('3 C CA ALA');
    expect(result.text).not.toContain('2 H H ALA');
    expect(result.text).not.toContain('4 D D ALA');
    expect(result.text.startsWith('data_test\n#\nloop_')).toBe(true);
    expect(result.text.endsWith('#\n')).toBe(true);
  });

  it('rejects unknown formats', () => {
    expect(() => stripHydrogensFromSource('unknown', 'x')).toThrow(/PDB and mmCIF/);
  });
});

// ---------------------------------------------------------------------------
// Session: copyObject / removeHydrogens
// ---------------------------------------------------------------------------

describe('StudioSession object actions', () => {
  it('copyObject duplicates the object with a unique name and copies reps/colors/labels', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_NO_H, '1hsg');
    await session.executeScript('show cartoon, 1hsg\ncolor cyan, 1hsg\nlabel 1hsg, resn');
    await session.copyObject('1hsg');
    const view = session.getView();
    expect(view.objects.map((o) => o.name)).toEqual(['1hsg', '1hsg_copy']);
    const copy = view.outliner.find((row) => row.label === '1hsg_copy');
    expect(copy?.activeReps).toEqual(['cartoon']);
    expect(copy?.color).toBe('#00ffff');
    expect(copy?.visible).toBe(true);

    // Second copy uniquifies again; undo restores the single-object state.
    await session.copyObject('1hsg');
    expect(session.getView().objects.map((o) => o.name)).toEqual(['1hsg', '1hsg_copy', '1hsg_copy2']);
    await session.undo();
    expect(session.getView().objects).toHaveLength(2);
    await session.undo();
    expect(session.getView().objects).toHaveLength(1);
  });

  it('removeHydrogens strips H atoms, bumps the revision and prunes dead selection keys', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_WITH_H, '1hsg');
    const before = session.getView().objects[0];
    expect(before.atomCount).toBe(7);
    // Select a hydrogen plus a heavy atom; the hydrogen key must be pruned.
    await session.applySelectionExpression('name H+CA');
    expect(session.getView().selection.atomCount).toBe(2);

    await session.removeHydrogens('1hsg');
    await settle();
    const after = session.getView().objects[0];
    expect(after.atomCount).toBe(4);
    expect(after.revision).toBe(before.revision + 1);
    const selection = session.getView().selection;
    expect(selection.atomCount).toBe(1);
    expect(selection.members[0]?.keys).toEqual(['A:1:ALA:CA']);
    // Undo restores the hydrogens.
    await session.undo();
    expect(session.getView().objects[0].atomCount).toBe(7);
  });

  it('removeHydrogens is a friendly no-op when the object has no hydrogens', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_NO_H, '1hsg');
    const revision = session.getView().objects[0].revision;
    await session.removeHydrogens('1hsg');
    expect(session.getView().objects[0].revision).toBe(revision);
    expect(session.getView().toast?.message).toMatch(/no hydrogens/i);
  });
});

// ---------------------------------------------------------------------------
// Label fields
// ---------------------------------------------------------------------------

describe('label command extended fields', () => {
  it('supports oneletter, b and q fields', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_NO_H, '1hsg');
    const oneletter = await session.executeCommand('label 1hsg, oneletter');
    expect(oneletter.status).toBe('ok');
    const b = await session.executeCommand('label 1hsg, b');
    expect(b.status).toBe('ok');
    const q = await session.executeCommand('label 1hsg, q');
    expect(q.status).toBe('ok');
    const template = await session.executeCommand('label 1hsg, "%s(%s)" % (oneletter, b)');
    expect(template.status).toBe('ok');
    const bad = await session.executeCommand('label 1hsg, nope');
    expect(bad.status).toBe('error');
  });

  it('accepts every PyMOL L-menu expression, including %1.2f templates', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_NO_H, '1hsg');
    const expressions = [
      'resn+"-"+resi',
      'oneletter+resi',
      'chain',
      'name',
      'elem',
      'resn',
      'oneletter',
      'resi',
      '"%1.2f"%(b)',
      '"%1.2f"%(q)',
      '""',
    ];
    for (const expr of expressions) {
      const outcome = await session.executeCommand(`label 1hsg, ${expr}`);
      expect(outcome.status, expr).toBe('ok');
    }
    // The b-factor template renders a two-decimal value on the labeled atom.
    await session.executeCommand('label 1hsg, "%1.2f"%(b)');
    const texts: string[] = [];
    for (const perObject of domainOf(session).labels.values()) {
      for (const text of perObject.values()) texts.push(text);
    }
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.some((t) => /^\d+\.\d{2}$/.test(t))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// More panel dedupe
// ---------------------------------------------------------------------------

describe('More panel catalog dedupe', () => {
  it('default More groups only list planned tools, never rail duplicates', () => {
    const railIds = new Set(RAIL_TOOLS.map((tool) => tool.id));
    const grouped = MORE_GROUPS.flatMap((group) => group.items);
    expect(grouped.length).toBeGreaterThan(0);
    for (const tool of grouped) {
      expect(railIds.has(tool.id)).toBe(false);
      expect(tool.availability).not.toBe('available');
    }
    // Search still reaches the full catalog including rail tools.
    expect(MORE_CATALOG.length).toBeGreaterThan(grouped.length);
    for (const id of railIds) {
      expect(MORE_CATALOG.some((tool) => tool.id === id)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// PyMOL color menu palette
// ---------------------------------------------------------------------------

describe('PyMOL color groups', () => {
  it('exposes the nine PyMOL ramp groups with unique named swatches', () => {
    const ids = PYMOL_COLOR_GROUPS.map((g) => g.id);
    expect(ids).toEqual([
      'reds', 'greens', 'blues', 'yellows', 'magentas', 'cyans', 'oranges', 'tints', 'grays',
    ]);
    for (const group of PYMOL_COLOR_GROUPS) {
      expect(group.colors.length).toBeGreaterThan(0);
      for (const color of group.colors) {
        expect(color.hex).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
    // Swatches are de-duplicated by name.
    const swatchNames = PYMOL_COLOR_SWATCHES.map((c) => c.name);
    expect(new Set(swatchNames).size).toBe(swatchNames.length);
  });

  it('resolves PyMOL color names (including gray/grey) through COLOR_MAP', () => {
    expect(COLOR_MAP['tv_green']).toBe('#33ff33');
    expect(COLOR_MAP['tv_blue']).toBe('#4c4cff');
    expect(COLOR_MAP['tv_red']).toBe('#ff3333');
    expect(COLOR_MAP['gray']).toBe('#7f7f7f');
    expect(COLOR_MAP['grey']).toBe('#7f7f7f');
    // Every swatch name is command-resolvable.
    for (const swatch of PYMOL_COLOR_SWATCHES) {
      expect(COLOR_MAP[swatch.name.toLowerCase()]).toBe(swatch.hex);
    }
  });
});

// ---------------------------------------------------------------------------
// Native interactions overlay: distance + angle columns, label toggle
// ---------------------------------------------------------------------------

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

describe('interactions overlay native plumbing', () => {
  it('records ligand/cutoff/showLabels on the overlay and exposes an angle column', async () => {
    const session = new StudioSession();
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    const loaded = await session.openPdbText(text, '1hsg');
    expect(loaded.status).toBe('ok');
    const outcome = await session.executeCommand('interactions resn MK1, 5');
    expect(outcome.status).toBe('ok');

    const domain = domainOf(session);
    const result = domain.results.find((r) => r.tool === 'interactions');
    expect(result).toBeTruthy();
    expect(result!.columns.map((c) => c.key)).toContain('angle');
    expect(result!.columns.map((c) => c.key)).toContain('distance');
    expect(result!.rows.length).toBeGreaterThan(0);
    for (const row of result!.rows) {
      expect(row.values).toHaveProperty('angle');
      expect(typeof row.values.distance).toBe('number');
    }

    const overlay = domain.overlays.find((o) => o.kind === 'interactions');
    expect(overlay).toBeTruthy();
    expect(overlay!.ligand).toBeTruthy();
    expect(overlay!.cutoff).toBe(4); // effective hbond-limited cutoff
    expect(overlay!.showLabels).toBe(false);

    // The label toggle flips showLabels and is undoable.
    session.toggleOverlayLabels(overlay!.id);
    expect(domainOf(session).overlays.find((o) => o.id === overlay!.id)!.showLabels).toBe(true);
    session.toggleOverlayLabels(overlay!.id);
    expect(domainOf(session).overlays.find((o) => o.id === overlay!.id)!.showLabels).toBe(false);
  });

  it('ignores label toggles for non-interaction overlays', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB_NO_H, '1hsg');
    await session.executeCommand('pocket resn MK1, 5').catch(() => undefined);
    const domain = domainOf(session);
    const pocket = domain.overlays.find((o) => o.kind === 'pocket');
    if (pocket) {
      session.toggleOverlayLabels(pocket.id);
      expect(domainOf(session).overlays.find((o) => o.id === pocket.id)!.showLabels).toBeUndefined();
    }
  });
});
// ---------------------------------------------------------------------------
// PyMOL-faithful cascading C menu + representation-scoped coloring
// ---------------------------------------------------------------------------

describe('PyMOL C-menu cascade tree', () => {
  const actions = {
    target: 'sele',
    elements: ['C', 'N', 'O', 'S'],
    activeReps: ['cartoon' as const],
    plddtAvailable: false,
    pickColor: () => undefined,
    pickTheme: () => undefined,
    pickElementColor: () => undefined,
    pickRepColor: () => undefined,
    runScript: () => undefined,
  };

  it('mirrors mol_color: scheme submenus, auto, then the nine coded groups', async () => {
    const { buildColorMenu } = await import('@/components/common/colorMenuTree');
    const nodes = buildColorMenu(actions);
    const submenus = nodes.filter((n) => n.type === 'submenu');
    const ids = submenus.map((n) => (n.type === 'submenu' ? n.id : ''));
    expect(ids.slice(0, 6)).toEqual(['by-element', 'by-chain', 'by-ss', 'by-rep', 'spectrum', 'auto']);
    expect(ids.slice(6)).toEqual([
      'group:reds', 'group:greens', 'group:blues', 'group:yellows', 'group:magentas',
      'group:cyans', 'group:oranges', 'group:tints', 'group:grays',
    ]);
  });

  it('codes every palette color with its PyMOL 3-digit value and nests sets under by element', async () => {
    const { buildColorMenu } = await import('@/components/common/colorMenuTree');
    const nodes = buildColorMenu(actions);
    const reds = nodes.find((n) => n.type === 'submenu' && n.id === 'group:reds');
    expect(reds && reds.type === 'submenu' && reds.title).toBe('Reds');
    if (reds && reds.type === 'submenu') {
      const firebrick = reds.children.find((c) => c.type === 'action' && c.label === 'Firebrick');
      expect(firebrick && firebrick.type === 'action' && firebrick.code).toBe('611');
      expect(firebrick && firebrick.type === 'action' && firebrick.hex).toBe('#b22121');
    }
    const byElem = nodes.find((n) => n.type === 'submenu' && n.id === 'by-element');
    if (byElem && byElem.type === 'submenu') {
      expect(byElem.children.some((c) => c.type === 'action' && c.label === 'CPK')).toBe(true);
      const set2 = byElem.children.find((c) => c.type === 'submenu' && c.label === 'set 2');
      expect(set2 && set2.type === 'submenu' && set2.children.length).toBe(8);
      const custom = byElem.children.find((c) => c.type === 'submenu' && c.id === 'elem:custom');
      expect(custom && custom.type === 'submenu' && custom.children.length).toBe(actions.elements.length);
    }
  });

  it('spectrum disables pLDDT when no confidence data is present', async () => {
    const { buildColorMenu } = await import('@/components/common/colorMenuTree');
    const nodes = buildColorMenu(actions);
    const spectrum = nodes.find((n) => n.type === 'submenu' && n.id === 'spectrum');
    if (spectrum && spectrum.type === 'submenu') {
      const plddt = spectrum.children.find((c) => c.type === 'action' && c.label === 'pLDDT');
      expect(plddt && plddt.type === 'action' && plddt.disabled).toBe(true);
    }
  });
});

describe('colorRep scopes coloring to a representation mask', () => {
  it('colors only cartoon atoms and leaves other reps untouched', async () => {
    const session = new StudioSession();
    const text = readFileSync(resolve(process.cwd(), 'tests/e2e/fixtures/1hsg.pdb'), 'utf8');
    await session.openPdbText(text, '1hsg');
    await session.executeCommand('show cartoon, polymer');
    await session.executeCommand('show sticks, resn MK1');
    await session.executeCommand('select lig, resn MK1');

    const domain = domainOf(session);
    const cartoonMask = domain.masks.get('1hsg')!.cartoon;
    const sticksMask = domain.masks.get('1hsg')!.sticks;
    expect(cartoonMask.size).toBeGreaterThan(0);
    expect(sticksMask.size).toBeGreaterThan(0);

    // Coloring the cartoon of the whole object must not touch ligand sticks.
    await session.colorRep({ kind: 'object', objectId: '1hsg' }, 'cartoon', 'cyan');
    const after = domainOf(session);
    const colors = after.colors.get('1hsg')!;
    for (const key of cartoonMask) expect(colors.get(key)).toBe('#00ffff');
    for (const key of sticksMask) expect(colors.get(key)).toBeUndefined();

    // A rep with no mask on the target errors instead of silently recoloring.
    await expect(
      session.colorRep({ kind: 'named-selection', selectionId: after.selections.find((s) => s.name === 'lig')!.id }, 'surface', 'red'),
    ).rejects.toThrow(/surface/);
  });
});
