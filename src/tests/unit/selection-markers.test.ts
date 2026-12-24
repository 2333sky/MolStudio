import { describe, expect, it } from 'vitest';
import { finalizeAtoms, type RawAtom } from '@/domain/atoms';
import { cartoonAtomMarkers } from '@/engine/selectionMarkers';
import type { ViewerProjectionObject } from '@/engine/types';

const raw: RawAtom[] = [
  { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'N', altloc: '', elem: 'N', x: 1, y: 2, z: 3, isPolymer: true, isSolvent: false },
  { chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 2, y: 3, z: 4, isPolymer: true, isSolvent: false },
  { chain: 'A', resSeq: 2, insCode: '', resn: 'GLY', name: 'CA', altloc: '', elem: 'C', x: 3, y: 4, z: 5, isPolymer: true, isSolvent: false },
];
const atoms = finalizeAtoms('obj', raw).atoms;
const [n, ca, gly] = atoms;
function object(visible = true): ViewerProjectionObject {
  return {
    objectId: 'obj', visible,
    masks: {
      cartoon: new Set(atoms.map(a => a.key)), sticks: new Set(), spheres: new Set(),
      surface: new Set(), lines: new Set(),
    },
    colors: new Map(), labels: new Map(),
  };
}
describe('cartoon atom selection markers', () => {
  it('marks the exact selected coordinate, including a single-atom residue', () => {
    const markers = cartoonAtomMarkers(object(), atoms, new Set([ca!.key, gly!.key]));
    expect(markers).toMatchObject([
      { label: ca!.key, x: 2, y: 3, z: 4 },
      { label: gly!.key, x: 3, y: 4, z: 5 },
    ]);
  });

  it('does not add spheres for an entire multi-atom residue', () => {
    expect(cartoonAtomMarkers(object(), atoms, new Set([n!.key, ca!.key]))).toEqual([]);
  });

  it('does not duplicate an atomic representation or reveal a hidden atom or object', () => {
    const selected = new Set([n!.key]);
    for (const kind of ['sticks', 'spheres', 'lines', 'dots'] as const) {
      const obj = object();
      obj.masks[kind] = new Set([n!.key]);
      expect(cartoonAtomMarkers(obj, atoms, selected)).toEqual([]);
    }
    const obj = object();
    obj.masks.cartoon = new Set([ca!.key]);
    expect(cartoonAtomMarkers(obj, atoms, selected)).toEqual([]);
    expect(cartoonAtomMarkers(object(false), atoms, selected)).toEqual([]);
    expect(cartoonAtomMarkers(object(), atoms, undefined)).toEqual([]);
  });
});
