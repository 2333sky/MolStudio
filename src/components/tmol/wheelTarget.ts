/**
 * Which residue a 3D right-click points at.
 *
 * The context-menu state only carries the menu title (`ASP 25:B`) and the hit
 * kind, so the wheel resolves the object from the sequence view. Kept free of
 * React and store imports so it can be unit-tested on its own.
 */

import type { ContextMenuState } from '@/domain/types';

export interface TmolResidueTarget {
  objectId: string;
  objectName: string;
  chain: string;
  resi: string;
  resn: string;
}

export interface SequenceLike {
  objectId: string;
  chain: string;
  residues: { resi: string; resn: string }[];
}

/** `ASP A:25` (the context-menu title the session builds) → residue identity. */
export function parseContextTitle(
  title: string,
): { resn: string; chain: string; resi: string } | null {
  const space = title.indexOf(' ');
  if (space <= 0) return null;
  const resn = title.slice(0, space).trim();
  const rest = title.slice(space + 1);
  const colon = rest.lastIndexOf(':');
  if (colon <= 0) return null;
  const chain = rest.slice(0, colon).trim();
  const resi = rest.slice(colon + 1).trim();
  if (!chain || !resi) return null;
  return { resn, chain, resi };
}

/**
 * Resolves the residue to exactly one object. Returns null when the residue is
 * missing or exists in more than one object — the wheel then shows its actions
 * disabled instead of guessing.
 */
export function resolveResidueTarget(
  menu: ContextMenuState,
  sequences: readonly SequenceLike[],
  objects: readonly { id: string; name: string }[],
): TmolResidueTarget | null {
  const parsed = parseContextTitle(menu.title);
  if (!parsed) return null;
  const objectIds = new Set<string>();
  for (const sequence of sequences) {
    if (sequence.chain !== parsed.chain) continue;
    if (
      sequence.residues.some(
        (residue) => residue.resi === parsed.resi && residue.resn === parsed.resn,
      )
    ) {
      objectIds.add(sequence.objectId);
    }
  }
  if (objectIds.size !== 1) return null;
  const objectId = [...objectIds][0];
  const object = objects.find((candidate) => candidate.id === objectId);
  if (!object) return null;
  return {
    objectId,
    objectName: object.name,
    chain: parsed.chain,
    resi: parsed.resi,
    resn: parsed.resn,
  };
}
