import type { AtomRecord } from '../domain/atoms';
import type { AnnotationMarker } from './annotations';
import type { ViewerProjectionObject } from './types';

/** Slightly brighter than the native selection tint, visible against a ribbon. */
const SELECTION_COLOR = '#e85a8c';

/**
 * Only incomplete residues need an additional atom-resolved visual. A full
 * residue/chain/object selection already has a native cartoon mark. Single-atom
 * residues still get a point because there is no independent atom geometry.
 * Never make hidden atoms visible or duplicate atom-resolved representations.
 */
export function cartoonAtomMarkers(
  obj: ViewerProjectionObject,
  atoms: readonly AtomRecord[],
  selected: ReadonlySet<string> | undefined,
): AnnotationMarker[] {
  if (!obj.visible || !selected?.size || !obj.masks.cartoon.size) return [];
  const total = new Map<string, number>();
  const chosen = new Map<string, number>();
  for (const atom of atoms) {
    total.set(atom.residueKey, (total.get(atom.residueKey) ?? 0) + 1);
    if (selected.has(atom.key)) {
      chosen.set(atom.residueKey, (chosen.get(atom.residueKey) ?? 0) + 1);
    }
  }
  const markers: AnnotationMarker[] = [];
  for (const atom of atoms) {
    if (!selected.has(atom.key) || !obj.masks.cartoon.has(atom.key)) continue;
    if (obj.masks.sticks.has(atom.key) || obj.masks.spheres.has(atom.key) ||
        obj.masks.lines.has(atom.key) || obj.masks.dots?.has(atom.key)) continue;
    const count = total.get(atom.residueKey) ?? 0;
    if (count > 1 && chosen.get(atom.residueKey) === count) continue;
    markers.push({
      x: atom.x, y: atom.y, z: atom.z,
      color: SELECTION_COLOR,
      label: atom.key,
    });
  }
  return markers;
}
