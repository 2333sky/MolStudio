import { describe, expect, it } from 'vitest';

import { parsePdbSegi, parsePdbStructureFallback } from '@/domain/pdb';
import { createDomainObject, emptyDomain, type DomainState } from '@/domain/state';
import { selectionSize } from '@/domain/atoms';
import {
  createSelectionEvalContext,
  evaluateSelectionText,
} from '@/selection/evaluate';
import { closestPairBetween } from '@/commands/handlers/analysis';
import { deriveProjection } from '@/stores/derive';
import { StudioSession } from '@/stores/session';
import { distanceBetween } from '@/tools/geometry';

/** Fixed-width PDB ATOM/HETATM line builder (segid in cols 73-76). */
function atomLine(opts: {
  record?: 'ATOM' | 'HETATM';
  serial: number;
  name: string;
  resn: string;
  chain: string;
  resi: number;
  x: number;
  y: number;
  z: number;
  segi?: string;
  elem?: string;
}): string {
  const record = (opts.record ?? 'ATOM').padEnd(6);
  const nameField = opts.name.length < 4 ? ` ${opts.name.padEnd(3)}` : opts.name.padEnd(4);
  const coord = (v: number) => v.toFixed(3).padStart(8);
  return (
    record +
    String(opts.serial).padStart(5) +
    ' ' +
    nameField +
    ' ' +
    opts.resn.padStart(3) +
    ' ' +
    opts.chain +
    String(opts.resi).padStart(4) +
    ' ' +
    '   ' +
    coord(opts.x) +
    coord(opts.y) +
    coord(opts.z) +
    '  1.00  0.00' +
    '      ' +
    (opts.segi ?? '').padEnd(4) +
    (opts.elem ?? '').padStart(2)
  );
}

function stateFromPdb(objectId: string, text: string): DomainState {
  const parsed = parsePdbStructureFallback(text, objectId);
  const { object } = createDomainObject({
    id: objectId,
    name: objectId,
    format: 'pdb',
    sourceText: text,
    info: { ...parsed, warnings: parsed.warnings },
  });
  const state = emptyDomain();
  state.objects.push(object);
  return state;
}

// One alanine residue (protein) + one deoxyadenosine residue (nucleic acid),
// both as ATOM records so both classify as polymer, plus a HETATM water.
const MIXED_PDB = [
  atomLine({ serial: 1, name: 'N', resn: 'ALA', chain: 'A', resi: 1, x: 0, y: 0, z: 0, elem: 'N' }),
  atomLine({ serial: 2, name: 'CA', resn: 'ALA', chain: 'A', resi: 1, x: 1.5, y: 0, z: 0, elem: 'C' }),
  atomLine({ serial: 3, name: 'C', resn: 'ALA', chain: 'A', resi: 1, x: 2, y: 1.4, z: 0, elem: 'C' }),
  atomLine({ serial: 4, name: 'O', resn: 'ALA', chain: 'A', resi: 1, x: 1.4, y: 2.4, z: 0, elem: 'O' }),
  atomLine({ serial: 5, name: 'P', resn: 'DA', chain: 'B', resi: 1, x: 10, y: 0, z: 0, elem: 'P' }),
  atomLine({ serial: 6, name: 'OP1', resn: 'DA', chain: 'B', resi: 1, x: 11, y: 1, z: 0, elem: 'O' }),
  atomLine({ serial: 7, name: "C5'", resn: 'DA', chain: 'B', resi: 1, x: 12, y: 0, z: 0, elem: 'C' }),
  atomLine({ record: 'HETATM', serial: 8, name: 'O', resn: 'HOH', chain: 'A', resi: 101, x: 20, y: 0, z: 0, elem: 'O' }),
  'END',
].join('\n');

describe('review fixes: protein selection operator', () => {
  it('protein is a strict subset of polymer that excludes nucleic acid residues', () => {
    const state = stateFromPdb('mix', MIXED_PDB);
    const ctx = createSelectionEvalContext(state);
    const protein = evaluateSelectionText('protein', ctx);
    const polymer = evaluateSelectionText('polymer', ctx);
    expect(selectionSize(polymer)).toBe(7);
    expect(selectionSize(protein)).toBe(4);
    const proteinKeys = protein.get('mix') ?? new Set<string>();
    const polymerKeys = polymer.get('mix') ?? new Set<string>();
    for (const key of proteinKeys) expect(polymerKeys.has(key)).toBe(true);
    for (const atom of state.objects[0].atoms) {
      expect(proteinKeys.has(atom.key)).toBe(atom.resn === 'ALA');
    }
    expect(selectionSize(evaluateSelectionText('protein and name CA', ctx))).toBe(1);
    expect(selectionSize(evaluateSelectionText('polymer and not protein', ctx))).toBe(3);
  });
});

describe('review fixes: parsePdbSegi first-model scoping', () => {
  it('ignores later models and keeps the first occurrence of duplicate serials', () => {
    const first = atomLine({ serial: 1, name: 'CA', resn: 'ALA', chain: 'A', resi: 1, x: 0, y: 0, z: 0, segi: 'SEG1', elem: 'C' });
    const dup = atomLine({ serial: 1, name: 'CA', resn: 'ALA', chain: 'A', resi: 1, x: 5, y: 0, z: 0, segi: 'DUP', elem: 'C' });
    const second = atomLine({ serial: 1, name: 'CA', resn: 'ALA', chain: 'A', resi: 1, x: 9, y: 0, z: 0, segi: 'SEG2', elem: 'C' });
    const multi = ['MODEL        1', first, dup, 'ENDMDL', 'MODEL        2', second, 'ENDMDL', 'END'].join('\n');
    const segi = parsePdbSegi(multi);
    expect(segi.get(1)).toBe('SEG1');
    expect(segi.size).toBe(1);
    // Without MODEL records a plain single-model file still parses.
    expect(parsePdbSegi([first, 'END'].join('\n')).get(1)).toBe('SEG1');
  });
});

describe('review fixes: closestPairBetween grid search', () => {
  function flatAtoms(seed: number, count: number, objectId: string) {
    let s = seed;
    const rand = () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0xffffffff;
    };
    const out = [];
    for (let i = 0; i < count; i++) {
      out.push({
        objectId,
        obj: {} as never,
        atom: {
          key: `${objectId}-${i}`,
          x: rand() * 40 - 20,
          y: rand() * 40 - 20,
          z: rand() * 40 - 20,
        },
      });
    }
    return out as unknown as Parameters<typeof closestPairBetween>[0];
  }

  it('matches brute-force minimum distance across random point sets', () => {
    for (const seed of [1, 7, 42, 1234, 999983]) {
      const left = flatAtoms(seed, 80, 'L');
      const right = flatAtoms(seed + 1, 80, 'R');
      let brute = Infinity;
      for (const a of left) {
        for (const b of right) {
          const d = distanceBetween(a.atom, b.atom);
          if (d < brute) brute = d;
        }
      }
      const found = closestPairBetween(left, right);
      expect(found).not.toBeNull();
      expect(found!.dist).toBeCloseTo(brute, 10);
      expect(distanceBetween(found!.pair[0].atom, found!.pair[1].atom)).toBeCloseTo(brute, 10);
    }
  });

  it('handles empty sets, identical single atoms, and far-apart clusters', () => {
    const a = flatAtoms(3, 1, 'X');
    expect(closestPairBetween(a, [])).toBeNull();
    expect(closestPairBetween([], a)).toBeNull();
    // Same atom on both sides is skipped.
    expect(closestPairBetween(a, a)).toBeNull();
    const far = flatAtoms(4, 5, 'Y');
    for (const f of far) {
      f.atom.x += 1000;
      f.atom.y += 1000;
      f.atom.z += 1000;
    }
    const found = closestPairBetween(a, far);
    expect(found).not.toBeNull();
    expect(found!.dist).toBeGreaterThan(1000);
  });
});

describe('review fixes: measurement labels follow current coordinates', () => {
  function measurementState(storedValue: number, missingAtom = false): DomainState {
    const text = [
      atomLine({ serial: 1, name: 'CA', resn: 'ALA', chain: 'A', resi: 1, x: 0, y: 0, z: 0, elem: 'C' }),
      atomLine({ serial: 2, name: 'CA', resn: 'ALA', chain: 'A', resi: 2, x: 3, y: 4, z: 0, elem: 'C' }),
      'END',
    ].join('\n');
    const state = stateFromPdb('m', text);
    const obj = state.objects[0];
    const refs = obj.atoms.map((atom) => ({
      objectId: obj.id,
      key: atom.key,
      chain: atom.chain,
      resi: atom.resi,
      resn: atom.resn,
      name: atom.name,
    }));
    if (missingAtom) refs[1] = { ...refs[1], key: 'gone' };
    state.overlays.push({
      id: 'ov-1',
      label: 'Distance d',
      kind: 'measurement',
      visible: true,
      members: new Map(),
      color: '#6d28d9',
    });
    state.measurements.push({
      id: 'meas-1',
      name: 'd',
      kind: 'distance',
      atoms: refs,
      value: storedValue,
      unit: 'Å',
      overlayId: 'ov-1',
      resultId: 'res-1',
    });
    return state;
  }

  it('recomputes the label from live atom positions instead of the stored value', () => {
    const projection = deriveProjection(measurementState(99));
    const segment = projection.overlays[0].segments[0];
    expect(segment.label).toBe('5.00 Å');
  });

  it('falls back to the stored value when a referenced atom is gone', () => {
    const projection = deriveProjection(measurementState(99, true));
    expect(projection.overlays[0].segments[0].label).toBe('99.00 Å');
  });
});

describe('review fixes: delete and label command edge cases', () => {
  it('delete resolves named selections case-insensitively', async () => {
    const session = new StudioSession();
    await session.openPdbText(MIXED_PDB, 'mix');
    await session.executeCommand('select MyPick, resi 1');
    const outcome = await session.executeCommand('delete mypick');
    expect(outcome.status).toBe('ok');
    const state = (session as unknown as { domain: DomainState }).domain;
    expect(state.selections).toHaveLength(0);
    // Atoms are untouched (delete only removes the definition).
    expect(state.objects[0].atoms.length).toBe(8);
  });

  it('label field values containing $& are inserted literally', async () => {
    const text = [
      atomLine({ serial: 1, name: 'CA', resn: '$&A', chain: 'A', resi: 1, x: 0, y: 0, z: 0, elem: 'C' }),
      'END',
    ].join('\n');
    const session = new StudioSession();
    await session.openPdbText(text, 'dollar');
    const outcome = await session.executeCommand('label all, resn');
    expect(outcome.status).toBe('ok');
    const state = (session as unknown as { domain: DomainState }).domain;
    const labels = state.labels.get(state.objects[0].id);
    expect(labels?.get(state.objects[0].atoms[0].key)).toBe('$&A');
  });
});