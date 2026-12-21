import { describe, expect, it } from 'vitest';
import { parseContextTitle, resolveResidueTarget } from '@/components/tmol/wheelTarget';
import type { ContextMenuState } from '@/domain/types';

/**
 * The wheel needs to know which residue (and which object) a right-click hit.
 * The context-menu state only carries the title (`ASP A:25`, built by the
 * session), so the target is resolved from the sequence view — and never
 * guessed when it is ambiguous.
 */

const SEQUENCES = [
  {
    objectId: 'obj',
    chain: 'A',
    residues: [
      { resi: '25', resn: 'ASP' },
      { resi: '26', resn: 'GLY' },
    ],
  },
  {
    objectId: 'other',
    chain: 'B',
    residues: [{ resi: '25', resn: 'ASP' }],
  },
];

const OBJECTS = [
  { id: 'obj', name: '1ubq' },
  { id: 'other', name: '2hbb' },
];

function menu(title: string, hitKind: ContextMenuState['hitKind'] = 'residue'): ContextMenuState {
  return { x: 10, y: 20, title, hitKind, actions: [] };
}

describe('parseContextTitle', () => {
  it('reads residue name, chain and number', () => {
    expect(parseContextTitle('ASP A:25')).toEqual({ resn: 'ASP', chain: 'A', resi: '25' });
    expect(parseContextTitle('ALA AA:25A')).toEqual({ resn: 'ALA', chain: 'AA', resi: '25A' });
  });

  it('rejects titles without a chain', () => {
    expect(parseContextTitle('Viewport')).toBeNull();
    expect(parseContextTitle('ASP 25')).toBeNull();
  });
});

describe('resolveResidueTarget', () => {
  it('resolves a residue that exists in exactly one object', () => {
    expect(resolveResidueTarget(menu('ASP A:25'), SEQUENCES, OBJECTS)).toEqual({
      objectId: 'obj',
      objectName: '1ubq',
      chain: 'A',
      resi: '25',
      resn: 'ASP',
    });
  });

  it('resolves the same residue number in another chain', () => {
    expect(resolveResidueTarget(menu('ASP B:25'), SEQUENCES, OBJECTS)?.objectId).toBe('other');
  });

  it('refuses to guess when two objects carry the same residue', () => {
    const duplicated = [SEQUENCES[0], { ...SEQUENCES[0], objectId: 'other' }];
    expect(resolveResidueTarget(menu('ASP A:25'), duplicated, OBJECTS)).toBeNull();
  });

  it('returns null for an unknown residue or a residue name mismatch', () => {
    expect(resolveResidueTarget(menu('ASP A:99'), SEQUENCES, OBJECTS)).toBeNull();
    expect(resolveResidueTarget(menu('GLU A:25'), SEQUENCES, OBJECTS)).toBeNull();
  });
});
