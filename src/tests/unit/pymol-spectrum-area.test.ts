import { describe, expect, it } from 'vitest';
import { StudioSession } from '@/stores/session';
import type { DomainState } from '@/domain/state';
import { COLOR_THEMES, isColorTheme } from '@/tools/colorThemes';

function ATOM(
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: number,
  x: number,
  y = 0,
  z = 0,
): string {
  const line = Array<string>(80).fill(' ');
  const put = (start: number, value: string) => {
    for (let i = 0; i < value.length; i++) line[start + i] = value[i];
  };
  put(0, resn === 'ALA' || resn === 'GLY' ? 'ATOM  ' : 'HETATM');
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
  put(76, name[0].padStart(2));
  return line.join('');
}

/** A tight cluster (buried), a spread-out residue (exposed) and two waters. */
const PDB = [
  'HEADER    PYMOL AREA FIXTURE',
  ATOM(1, 'N', 'ALA', 'A', 1, 0.0, 0.0, 0.0),
  ATOM(2, 'CA', 'ALA', 'A', 1, 1.2, 0.4, 0.0),
  ATOM(3, 'C', 'ALA', 'A', 1, 1.6, 1.6, 0.3),
  ATOM(4, 'O', 'ALA', 'A', 1, 1.1, 2.6, 0.2),
  ATOM(5, 'CB', 'ALA', 'A', 1, 2.4, -0.5, 0.6),
  ATOM(6, 'N', 'GLY', 'A', 2, 12.0, 0.0, 0.0),
  ATOM(7, 'CA', 'GLY', 'A', 2, 20.0, 6.0, 0.0),
  ATOM(8, 'C', 'GLY', 'A', 2, 30.0, 0.0, 8.0),
  ATOM(9, 'O', 'GLY', 'A', 2, 40.0, -6.0, 0.0),
  ATOM(10, 'O', 'HOH', 'W', 101, 3.0, 0.0, 0.0),
  ATOM(11, 'O', 'HOH', 'W', 102, 25.0, 3.0, 3.0),
  'END',
].join('\n');

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function colorMap(session: StudioSession): Map<string, string> {
  return new Map(domainOf(session).colors.get('1hsg') ?? []);
}

function solventKeys(session: StudioSession): string[] {
  const obj = domainOf(session).objects[0]!;
  return obj.atoms.filter((atom) => atom.isSolvent).map((atom) => atom.key);
}

describe('PyMOL spectrum → area (molecular) / area (solvent)', () => {
  it('registers both area themes', () => {
    expect(COLOR_THEMES).toContain('area_molecular');
    expect(COLOR_THEMES).toContain('area_solvent');
    expect(isColorTheme('area_molecular')).toBe(true);
  });

  it('colors non-solvent atoms by accessible area and leaves solvent alone', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const outcome = await session.executeCommand('color area_molecular, all');
    expect(outcome.status).toBe('ok');

    const colors = colorMap(session);
    expect(colors.size).toBe(9);
    for (const key of solventKeys(session)) expect(colors.has(key)).toBe(false);

    // Buried and exposed atoms must not collapse to one color.
    expect(new Set(colors.values()).size).toBeGreaterThan(1);
  });

  it('uses a different probe radius for the solvent-accessible area', async () => {
    const molecular = new StudioSession();
    await molecular.openPdbText(PDB, '1hsg');
    await molecular.executeCommand('color area_molecular, all');

    const solvent = new StudioSession();
    await solvent.openPdbText(PDB, '1hsg');
    await solvent.executeCommand('color area_solvent, all');

    const a = colorMap(molecular);
    const b = colorMap(solvent);
    expect([...a.keys()].sort()).toEqual([...b.keys()].sort());
    expect([...a.entries()]).not.toEqual([...b.entries()]);
  });

  it('refuses a solvent-only selection the way util.color_by_area does', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const outcome = await session.executeCommand('color area_molecular, resn HOH');
    expect(outcome.status).toBe('error');
    expect(outcome.message).toMatch(/non-solvent/i);
    expect(colorMap(session).size).toBe(0);
  });

  it('warns when a mixed selection contains solvent', async () => {
    const session = new StudioSession();
    await session.openPdbText(PDB, '1hsg');

    const outcome = await session.executeCommand('color area_solvent, resn ALA or resn HOH');
    expect(outcome.status).toBe('ok');
    expect(outcome.warnings?.join(' ')).toMatch(/solvent/i);
    expect(colorMap(session).size).toBe(5);
  });

  it('offers both rows in the C menu spectrum submenu', async () => {
    const { buildColorMenu } = await import('@/components/common/colorMenuTree');
    const scripts: string[] = [];
    const nodes = buildColorMenu({
      target: 'sele',
      activeReps: [],
      plddtAvailable: false,
      pickColor: () => undefined,
      pickRepColor: () => undefined,
      clearRepColor: () => undefined,
      runScript: (script) => scripts.push(script),
    });
    const spectrum = nodes.find((node) => node.type === 'submenu' && node.id === 'spectrum');
    expect(spectrum?.type).toBe('submenu');
    if (!spectrum || spectrum.type !== 'submenu') return;
    const labels = spectrum.children.map((child) => (child.type === 'action' ? child.label : ''));
    expect(labels).toContain('area (molecular)');
    expect(labels).toContain('area (solvent)');

    for (const child of spectrum.children) {
      if (child.type === 'action' && child.id.startsWith('sp-area')) child.run();
    }
    expect(scripts).toEqual(['color area_molecular, sele', 'color area_solvent, sele']);
  });
});
