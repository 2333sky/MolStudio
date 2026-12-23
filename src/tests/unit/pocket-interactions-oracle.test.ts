import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AtomSelection } from '@/domain/atoms';
import type { DomainState } from '@/domain/state';
import { StudioSession } from '@/stores/session';

interface PocketOracleRow {
  residue: string;
  chain: string;
  distance: number;
  distance_raw: number;
  atoms: number;
  object: string;
  /** Environment atom that produced `distance_raw`. */
  nearest_key: string;
  /** Reference atom `distance_raw` was measured to. */
  nearest_reference_key: string;
}

interface InteractionOracleRow {
  interaction: string;
  ligandAtom: string;
  residue: string;
  chain: string;
  proteinAtom: string;
  object: string;
  distance: number;
  distance_raw: number;
  ligand_key: string;
  partner_key: string;
}

interface ExpectedProvenance {
  toolId: string;
  algorithm: string;
  algorithmVersion: string;
  parameters: Record<string, string | number | boolean | null>;
  units: string[];
}

interface PocketInteractionsOracle {
  source: string;
  definition: {
    pocket: {
      reference: string;
      cutoff_angstrom: number;
      heavy_only: boolean;
      byres: boolean;
      units: string;
    };
    interactions: {
      effective_cutoff_angstrom: number;
      requested_cutoff_angstrom: number;
      salt_bridge: string;
      hbond: string;
      hydrophobic: string;
      units: string;
    };
  };
  fixture: { path: string; sha256: string; atom_count: number };
  query: {
    object_name: string;
    reference_resn: string;
    reference_atoms: number;
    reference_heavy_atoms: number;
    pocket_command: string;
    interactions_command: string;
  };
  pocket: {
    rows: PocketOracleRow[];
    row_count: number;
    selection_atom_count: number;
    warnings: string[];
    expected_provenance: ExpectedProvenance;
  };
  interactions: {
    rows: InteractionOracleRow[];
    row_count: number;
    counts: Record<string, number>;
    overlay_atom_count: number;
    warnings: string[];
    expected_provenance: ExpectedProvenance;
  };
}

const ROOT = process.cwd();
const FIXTURE_PATH = 'tests/e2e/fixtures/1hsg.pdb';
const ORACLE = JSON.parse(
  readFileSync(resolve(ROOT, 'tests/oracle/pocket-interactions-oracle.json'), 'utf8'),
) as PocketInteractionsOracle;

function domainOf(session: StudioSession): DomainState {
  return (session as unknown as { domain: DomainState }).domain;
}

function countSelection(sel: AtomSelection): number {
  let total = 0;
  for (const keys of sel.values()) total += keys.size;
  return total;
}

function countMembers(row: { members: AtomSelection }): number {
  return countSelection(row.members);
}

/**
 * Distance between the two atom ends a row records, recomputed from the loaded
 * coordinates: the reported value must be auditable as one atom pair.
 */
function pairDistance(
  session: StudioSession,
  row: DomainState['results'][number]['rows'][number],
): number {
  const [from, to] = row.identity?.ends ?? [];
  if (!from || !to) throw new Error('row records fewer than two atom ends');
  const objects = domainOf(session).objects;
  const a = objects.find((obj) => obj.id === from.objectId)?.byKey.get(from.key);
  const b = objects.find((obj) => obj.id === to.objectId)?.byKey.get(to.key);
  if (!a || !b) throw new Error('recorded atom end is not in the loaded objects');
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function provenanceOf(result: DomainState['results'][number]): ExpectedProvenance {
  return {
    toolId: result.provenance.toolId,
    algorithm: result.provenance.algorithm,
    algorithmVersion: result.provenance.algorithmVersion,
    parameters: result.provenance.parameters,
    units: result.provenance.units,
  };
}

function pocketValues(row: PocketOracleRow): Record<string, string | number> {
  return {
    residue: row.residue,
    chain: row.chain,
    distance: row.distance,
    atoms: row.atoms,
    object: row.object,
  };
}

function interactionValues(row: InteractionOracleRow): Record<string, string | number> {
  return {
    interaction: row.interaction,
    ligandAtom: row.ligandAtom,
    residue: row.residue,
    chain: row.chain,
    proteinAtom: row.proteinAtom,
    object: row.object,
    distance: row.distance,
    // The headless heuristic fallback has no bond graph for angle derivation.
    angle: '—',
  };
}

describe('independent pocket/interactions geometry oracle', () => {
  it('pins the independent script, query definition, fixture hash and atom count', async () => {
    expect(ORACLE.source).toContain('independent stdlib PDB parser and geometry');
    expect(ORACLE.source).toContain('does not import production modules');
    const generator = readFileSync(resolve(ROOT, 'tests/oracle/pocket_interactions_oracle.py'), 'utf8');
    expect(generator).toContain('import argparse');
    expect(generator).not.toMatch(/^\s*(?:from|import)\s+.*(?:src\/|@\/)/m);
    expect(ORACLE.definition.pocket.cutoff_angstrom).toBe(5);
    expect(ORACLE.definition.pocket.heavy_only).toBe(true);
    expect(ORACLE.definition.pocket.byres).toBe(true);
    expect(ORACLE.definition.interactions.effective_cutoff_angstrom).toBe(4);
    expect(ORACLE.query.pocket_command).toBe('pocket resn MK1, 5');
    expect(ORACLE.query.interactions_command).toBe('interactions resn MK1, 5');
    expect(ORACLE.fixture.path).toBe(FIXTURE_PATH);

    const bytes = readFileSync(resolve(ROOT, FIXTURE_PATH));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(ORACLE.fixture.sha256);

    const session = new StudioSession();
    const loaded = await session.openPdbText(bytes.toString('utf8'), ORACLE.query.object_name);
    expect(loaded.status).toBe('ok');
    const obj = domainOf(session).objects[0]!;
    expect(obj.atoms.length).toBe(ORACLE.fixture.atom_count);
    const reference = obj.atoms.filter((atom) => atom.resn === ORACLE.query.reference_resn);
    expect(reference.length).toBe(ORACLE.query.reference_atoms);
    expect(reference.filter((atom) => !atom.isHydrogen).length).toBe(
      ORACLE.query.reference_heavy_atoms,
    );
  });

  it('matches production pocket and interactions output item by item', async () => {
    const session = new StudioSession();
    const loaded = await session.openPdbText(
      readFileSync(resolve(ROOT, FIXTURE_PATH), 'utf8'),
      ORACLE.query.object_name,
    );
    expect(loaded.status).toBe('ok');

    const pocketOutcome = await session.executeCommand(ORACLE.query.pocket_command);
    const interactionsOutcome = await session.executeCommand(
      `${ORACLE.query.interactions_command}, engine=geometric`,
    );
    expect(pocketOutcome.status).toBe('ok');
    expect(pocketOutcome.compatibility).toBe('extension');
    expect(interactionsOutcome.status).toBe('ok');
    expect(interactionsOutcome.compatibility).toBe('extension');
    expect(pocketOutcome.warnings ?? []).toEqual(ORACLE.pocket.warnings);
    expect(interactionsOutcome.warnings ?? []).toEqual(ORACLE.interactions.warnings);
    expect(pocketOutcome.message).toBe(
      `Ligand neighborhood: ${ORACLE.pocket.row_count} residues, ${ORACLE.pocket.selection_atom_count} atoms within ${ORACLE.definition.pocket.cutoff_angstrom} Å.`,
    );
    const countsText = Object.entries(ORACLE.interactions.counts)
      .map(([name, count]) => `${name}: ${count}`)
      .join(', ');
    // The headless path is the geometric screen, and it says so; the requested
    // 5 Å is clamped to the published 4 Å maximum and both values are reported.
    expect(interactionsOutcome.message).toBe(
      `Interactions (geometric screen): ${ORACLE.interactions.row_count} contact rows ≤ ${ORACLE.definition.interactions.effective_cutoff_angstrom} Å (requested ${ORACLE.definition.interactions.requested_cutoff_angstrom} Å) (${countsText}).`,
    );

    const domain = domainOf(session);
    const pocket = domain.results.find((result) => result.tool === 'pocket');
    const interactions = domain.results.find((result) => result.tool === 'interactions');
    expect(pocket).toBeTruthy();
    expect(interactions).toBeTruthy();
    if (!pocket || !interactions) return;

    expect(provenanceOf(pocket)).toEqual(ORACLE.pocket.expected_provenance);
    expect(provenanceOf(interactions)).toEqual(ORACLE.interactions.expected_provenance);
    expect(pocket.warnings).toEqual(ORACLE.pocket.warnings);
    expect(interactions.warnings).toEqual(ORACLE.interactions.warnings);

    expect(pocket.rows).toHaveLength(ORACLE.pocket.row_count);
    expect(ORACLE.pocket.rows).toHaveLength(ORACLE.pocket.row_count);
    pocket.rows.forEach((row, index) => {
      const expected = ORACLE.pocket.rows[index]!;
      expect(row.values).toEqual(pocketValues(expected));
      expect(countMembers(row)).toBe(expected.atoms);
      // Both ends of the reported distance, independently recomputed by the
      // oracle: the value is auditable as one atom pair.
      const ends = row.identity?.ends ?? [];
      expect(ends.map((end) => end.role)).toEqual(['reference', 'environment']);
      expect(ends[0]!.key).toBe(expected.nearest_reference_key);
      expect(ends[1]!.key).toBe(expected.nearest_key);
      expect(pairDistance(session, row)).toBeCloseTo(expected.distance_raw, 6);
      expect(row.identity?.machine.distance_A).toBeCloseTo(expected.distance_raw, 6);
    });

    expect(interactions.rows).toHaveLength(ORACLE.interactions.row_count);
    expect(ORACLE.interactions.rows).toHaveLength(ORACLE.interactions.row_count);
    const actualCounts: Record<string, number> = {};
    interactions.rows.forEach((row, index) => {
      const expected = ORACLE.interactions.rows[index]!;
      expect(row.values).toEqual(interactionValues(expected));
      expect(countMembers(row)).toBe(2);
      // Same audit for the screen: ligand end, partner end, one pair distance.
      const ends = row.identity?.ends ?? [];
      expect(ends.map((end) => end.role)).toEqual(['ligand', 'partner']);
      expect(ends[0]!.key).toBe(expected.ligand_key);
      expect(ends[1]!.key).toBe(expected.partner_key);
      expect(pairDistance(session, row)).toBeCloseTo(expected.distance_raw, 6);
      const category = String(row.values.interaction);
      // Every geometric category is a candidate, never a confirmed interaction.
      expect(category).toMatch(/ candidate$/);
      actualCounts[category] = (actualCounts[category] ?? 0) + 1;
    });
    expect(actualCounts).toEqual(ORACLE.interactions.counts);

    const pocketOverlay = domain.overlays.find((overlay) => overlay.kind === 'pocket');
    const interactionsOverlay = domain.overlays.find((overlay) => overlay.kind === 'interactions');
    expect(pocketOverlay).toBeTruthy();
    expect(interactionsOverlay).toBeTruthy();
    if (!pocketOverlay || !interactionsOverlay) return;
    expect(countSelection(pocketOverlay.members)).toBe(ORACLE.pocket.selection_atom_count);
    expect(countSelection(interactionsOverlay.members)).toBe(
      ORACLE.interactions.overlay_atom_count,
    );
    const pocketRowAtomTotal = pocket.rows.reduce((total, row) => total + countMembers(row), 0);
    expect(pocketRowAtomTotal).toBe(ORACLE.pocket.selection_atom_count);
  });
});
