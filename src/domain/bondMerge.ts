import type { AtomBond, AtomRecord } from './atoms';

/**
 * Preserve explicit bond topology (`order`, `aromatic`, typed metal-coordination
 * `kind`) from source object(s) onto a parsed target object so re-parsing PDB
 * or mmCIF text never drops chemical bond metadata or connectivity. Union
 * semantics: deduplicated by unordered endpoint-key pair, restricted to
 * endpoint keys present in `validKeys`, keeping larger `order`, any `aromatic`
 * flag, and never downgrading a `'metal-coordination'` kind from either source.
 */
export function mergePreservedBonds(
  parsedBonds: ReadonlyArray<AtomBond>,
  sourceBonds: ReadonlyArray<AtomBond>,
  validKeys: ReadonlyMap<string, AtomRecord>,
): AtomBond[] {
  const byPair = new Map<string, AtomBond>();
  for (const bond of [...parsedBonds, ...sourceBonds]) {
    if (!validKeys.has(bond.a) || !validKeys.has(bond.b) || bond.a === bond.b) continue;
    const [lo, hi] = bond.a < bond.b ? [bond.a, bond.b] : [bond.b, bond.a];
    const k = `${lo}|${hi}`;
    const existing = byPair.get(k);
    if (existing) {
      if (bond.aromatic && !existing.aromatic) existing.aromatic = true;
      if (bond.order !== undefined && (existing.order === undefined || bond.order > existing.order)) {
        existing.order = bond.order;
      }
      if (bond.kind === 'metal-coordination' && existing.kind !== 'metal-coordination') {
        existing.kind = 'metal-coordination';
      } else if (bond.kind && !existing.kind) {
        existing.kind = bond.kind;
      }
    } else {
      byPair.set(k, {
        a: lo,
        b: hi,
        ...(bond.order !== undefined ? { order: bond.order } : {}),
        ...(bond.aromatic ? { aromatic: true } : {}),
        ...(bond.kind ? { kind: bond.kind } : {}),
      });
    }
  }
  return [...byPair.values()];
}
