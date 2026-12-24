import { AtomSelection, addKeys } from '../domain/atoms';
import type { DomainObject } from '../domain/state';

export interface InteractionsOptions {
  cutoff: number;
  /**
   * Which objects the environment is searched in.
   * - `reference-objects` (default): only the objects that carry ligand atoms
   *   are searched, and a ligand atom is only ever paired with an environment
   *   atom of its own object, so no distance is measured between two objects.
   * - `all-objects`: every loaded object is searched against every ligand
   *   atom. This is the legacy behaviour and only makes sense when the objects
   *   share one coordinate frame (i.e. they were superimposed on purpose).
   */
  scope?: InteractionsScope;
}

export type InteractionsScope = 'reference-objects' | 'all-objects';

export interface InteractionRowDraft {
  values: Record<string, string | number>;
  members: AtomSelection;
  /** Unrounded distance (Å) behind the rounded `values.distance`. */
  distance: number;
  /** Ligand-side atom of the closest pair. */
  ligand: { objectId: string; key: string };
  /** Environment-side atom of the closest pair. */
  partner: { objectId: string; key: string };
}

export interface InteractionsAnalysis {
  rows: InteractionRowDraft[];
  overlay: AtomSelection;
  warnings: string[];
  counts: Record<string, number>;
  cutoff: number;
  /** Every object whose atoms were searched, including objects that produced no rows. */
  searchedObjectIds: string[];
}

const CATEGORY_ORDER = ['Salt bridge', 'H-bond', 'Hydrophobic'];

/**
 * Display label of a geometric category. Every category this screen produces
 * is a heavy-atom candidate: it establishes neither formal charges nor
 * protonation nor donor/acceptor geometry, so a row is never a confirmed
 * interaction.
 */
const CATEGORY_LABELS: Record<string, string> = {
  'Salt bridge': 'Salt bridge candidate',
  'H-bond': 'H-bond candidate',
  Hydrophobic: 'Hydrophobic candidate',
};

function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? `${category} candidate`;
}

const ANIONIC = new Set(['ASP', 'GLU']);
const CATIONIC = new Set(['LYS', 'ARG', 'HIS']);

/** Largest category distance threshold (hydrophobic). */
export const INTERACTION_MAX_CUTOFF = 4.0;

function dist(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function isPolar(elem: string): boolean {
  const e = elem.toUpperCase();
  return e === 'N' || e === 'O';
}

function categorize(
  ligandAtom: DomainObject['atoms'][number],
  proteinAtom: DomainObject['atoms'][number],
  d: number,
): string | null {
  if (!proteinAtom.isPolymer) return null;
  if (proteinAtom.isHydrogen || ligandAtom.isHydrogen) return null;
  const le = ligandAtom.elem.toUpperCase();
  const pe = proteinAtom.elem.toUpperCase();
  if (isPolar(le) && isPolar(pe) && d <= 4.0) {
    const pname = proteinAtom.name.toUpperCase();
    const chargedSidechain =
      (ANIONIC.has(proteinAtom.resn) && ['OD1', 'OD2', 'OE1', 'OE2'].includes(pname)) ||
      (CATIONIC.has(proteinAtom.resn) && ['NZ', 'NH1', 'NH2', 'NE', 'ND1', 'NE2'].includes(pname));
    if (chargedSidechain) return 'Salt bridge';
  }
  if (isPolar(le) && isPolar(pe) && d <= 3.5) return 'H-bond';
  if (le === 'C' && pe === 'C' && d <= 4.0) return 'Hydrophobic';
  return null;
}

/**
 * Heavy-atom contact candidates between a ligand selection and polymer
 * environment atoms.
 *
 * Categories: salt bridge (charged sidechain N/O ↔ ligand N/O ≤ 4.0 Å), H-bond
 * (N/O ↔ N/O ≤ 3.5 Å), hydrophobic (C ↔ C ≤ 4.0 Å). One row per
 * category + object + environment residue, closest pair. This is a geometric
 * screen: no formal charges, no donor/acceptor orientation, no hydrogens, so
 * every row is labelled a candidate.
 *
 * By default a ligand atom is only compared with environment atoms of its own
 * object (`reference-objects` scope), because two independently loaded objects
 * do not share a coordinate frame and a distance between them is meaningless.
 * `all-objects` restores the legacy cross-object screening and says so.
 *
 * The environment must contain polymer atoms. Without them the screen cannot
 * classify anything (every category requires a polymer partner), so it fails
 * with an explicit "unsupported environment" instead of returning a zero-hit
 * result that looks like a successful calculation.
 */
export function analyzeInteractions(
  objects: DomainObject[],
  ligand: AtomSelection,
  options: InteractionsOptions,
): InteractionsAnalysis {
  const cutoff = options.cutoff;
  if (!Number.isFinite(cutoff) || cutoff <= 0) {
    throw new Error(`Interactions cutoff must be a positive number in Å (got '${String(cutoff)}').`);
  }
  if (cutoff > 20) throw new Error(`Interactions cutoff must be at most 20 Å (got ${cutoff}).`);
  const scope: InteractionsScope = options.scope ?? 'reference-objects';
  const effectiveCutoff = Math.min(cutoff, INTERACTION_MAX_CUTOFF);
  const warnings: string[] = [];
  const ligandAtoms: { obj: DomainObject; atom: DomainObject['atoms'][number] }[] = [];
  for (const obj of objects) {
    const keys = ligand.get(obj.id);
    if (!keys || keys.size === 0) continue;
    for (const atom of obj.atoms) if (keys.has(atom.key)) ligandAtoms.push({ obj, atom });
  }
  if (ligandAtoms.length === 0) throw new Error('Interactions: ligand selection is empty.');
  if (ligandAtoms.every((a) => a.atom.isHydrogen)) {
    throw new Error('Interactions: ligand selection contains only hydrogen atoms.');
  }

  const candidateObjects = objects.filter((o) => o.atoms.length > 0);
  const searchedObjects =
    scope === 'all-objects'
      ? candidateObjects
      : candidateObjects.filter((o) => (ligand.get(o.id)?.size ?? 0) > 0);
  const searchedIds = new Set(searchedObjects.map((o) => o.id));
  const searchedObjectIds = searchedObjects.map((o) => o.id);

  const hasAnyHydrogen = searchedObjects.some((o) => o.atoms.some((a) => a.isHydrogen));
  if (!hasAnyHydrogen) {
    warnings.push(
      'No hydrogen atoms are present; H-bonds and salt bridges are inferred from heavy-atom geometry (heuristic).',
    );
  }
  warnings.push(
    'Interaction categories are a heavy-atom heuristic (no formal charge or angle assignment); use for triage.',
  );

  const ligandHeavy = ligandAtoms.filter(({ atom }) => !atom.isHydrogen);
  type LigandAtom = { objectId: string; atom: DomainObject['atoms'][number] };
  const allLigandHeavy: LigandAtom[] = ligandHeavy.map(({ obj, atom }) => ({ objectId: obj.id, atom }));
  const ligandHeavyByObject = new Map<string, LigandAtom[]>();
  for (const entry of allLigandHeavy) {
    const list = ligandHeavyByObject.get(entry.objectId);
    if (list) list.push(entry);
    else ligandHeavyByObject.set(entry.objectId, [entry]);
  }
  const hasPolymer = searchedObjects.some((o) => o.atoms.some((a) => a.isPolymer));
  if (!hasPolymer) {
    const polymerElsewhere = objects.some(
      (o) => !searchedIds.has(o.id) && o.atoms.some((a) => a.isPolymer),
    );
    throw new Error(
      polymerElsewhere
        ? 'Interactions: unsupported environment — the object(s) carrying the ligand selection contain no polymer atoms. The geometric screen classifies contacts against a polymer environment inside the same object; load the protein into the same object, or re-run with scope=all_objects if the objects share one coordinate frame (or use the Mol* native engine with a viewer).'
        : 'Interactions: unsupported environment — no polymer atoms are loaded. The geometric contact screen classifies contacts against a polymer environment only; load the protein (or use the Mol* native engine with a viewer) and re-run.',
    );
  }
  if (scope === 'all-objects' && searchedObjects.length > 1) {
    warnings.push(
      `Environment searched across ${searchedObjects.length} objects in a shared coordinate frame; this assumes the structures are superimposed.`,
    );
  }

  interface Best {
    category: string;
    ligand: DomainObject['atoms'][number];
    ligandObjectId: string;
    protein: DomainObject['atoms'][number];
    proteinObjectId: string;
    distance: number;
  }
  const bestByKey = new Map<string, Best>();
  for (const obj of searchedObjects) {
    const partners = scope === 'all-objects' ? allLigandHeavy : (ligandHeavyByObject.get(obj.id) ?? []);
    if (partners.length === 0) continue;
    for (const pAtom of obj.atoms) {
      if (ligand.get(obj.id)?.has(pAtom.key)) continue;
      if (!pAtom.isPolymer) continue;
      if (pAtom.isHydrogen) continue;
      const pe = pAtom.elem.toUpperCase();
      if (pe !== 'C' && !isPolar(pe)) continue;
      for (const { objectId: ligandObjectId, atom: lAtom } of partners) {
        const le = lAtom.elem.toUpperCase();
        if (pe === 'C' && le !== 'C') continue;
        if (pe !== 'C' && !isPolar(le)) continue;
        const d = dist(lAtom, pAtom);
        if (d > effectiveCutoff + 1e-9) continue;
        const category = categorize(lAtom, pAtom, d);
        if (!category) continue;
        const key = `${category}|${ligandObjectId}|${lAtom.residueKey}|${obj.id}|${pAtom.residueKey}`;
        const prev = bestByKey.get(key);
        if (!prev || d < prev.distance) {
          bestByKey.set(key, {
            category,
            ligand: lAtom,
            ligandObjectId,
            protein: pAtom,
            proteinObjectId: obj.id,
            distance: d,
          });
        }
      }
    }
  }

  const entries = [...bestByKey.values()].sort((a, b) => {
    if (a.distance !== b.distance) return a.distance - b.distance;
    const c = CATEGORY_ORDER.indexOf(a.category) - CATEGORY_ORDER.indexOf(b.category);
    if (c !== 0) return c;
    if (a.protein.chain !== b.protein.chain) return a.protein.chain.localeCompare(b.protein.chain);
    return a.protein.resi.localeCompare(b.protein.resi, undefined, { numeric: true });
  });

  const rows: InteractionRowDraft[] = [];
  const overlay: AtomSelection = new Map();
  const counts: Record<string, number> = {};
  for (const entry of entries) {
    const label = categoryLabel(entry.category);
    counts[label] = (counts[label] ?? 0) + 1;
    const members: AtomSelection = new Map();
    addKeys(members, entry.ligandObjectId, [entry.ligand.key]);
    addKeys(members, entry.proteinObjectId, [entry.protein.key]);
    addKeys(overlay, entry.ligandObjectId, [entry.ligand.key]);
    addKeys(overlay, entry.proteinObjectId, [entry.protein.key]);
    rows.push({
      values: {
        interaction: label,
        ligandAtom: entry.ligand.name,
        residue: `${entry.protein.resn} ${entry.protein.resi}`,
        chain: entry.protein.chain,
        proteinAtom: entry.protein.name,
        distance: Math.round(entry.distance * 100) / 100,
      },
      members,
      distance: entry.distance,
      ligand: { objectId: entry.ligandObjectId, key: entry.ligand.key },
      partner: { objectId: entry.proteinObjectId, key: entry.protein.key },
    });
  }
  if (rows.length === 0) {
    warnings.push(`No interactions found within ${effectiveCutoff} Å of the ligand.`);
  }
  return { rows, overlay, warnings, counts, cutoff: effectiveCutoff, searchedObjectIds };
}
