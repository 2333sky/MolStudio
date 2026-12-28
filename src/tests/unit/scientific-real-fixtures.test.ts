/**
 * Real PDB/mmCIF scientific regression fixtures cross-checked against an
 * independent tool (Biopython 1.89 / NumPy 2.5.5) or a recorded, hand-verified
 * reference (`tests/fixtures/scientific/reference.json`).
 *
 * Allowed cross-tool definition differences are documented in
 * `ref.tool_definition_differences` and summarized per block below:
 * - SS: deposited HELIX/SHEET (author/DSSP) vs Kabsch–Sander `computeUnitDSSP`
 *   geometry; exact Biopython `_struct_conf`/`_struct_sheet_range` cross-check for
 *   the deposited table, and exact per-residue preservation rule for merge.
 * - h_add: pH 7 amino-acid templates + N–H length 1.01 Å (not a pKa/tautomer
 *   solver); Biopython supplies independent C–N distances and chain positions.
 * - Metal coordination: Biopython NeighborSearch is pure geometric ≤4.0 Å (14
 *   atoms incl. ring carbons); Mol* applies chemical coordination criteria and
 *   `distanceMax = min(cutoff, 3.0)` (4 ligands). Assert exact coordinating set
 *   and verify non-coordinating geometric neighbors are excluded.
 * - H-bonds: Biopython reference is N/O geometric ≤3.5 Å without angle typing;
 *   Mol* 'Hydrogen Bond' uses donor/acceptor typing + angles and caps
 *   `distanceMax` at 3.5 Å. On 1Hsg MK1 both yield the identical 15 N/O pairs
 *   (exact pair-set equality + ≤0.001 Å distance agreement asserted).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StructureElement, StructureProperties, Unit } from 'molstar/lib/mol-model/structure.js';
import { SecondaryStructureType } from 'molstar/lib/mol-model/structure/model/types.js';
import {
  computeUnitDSSP,
  DefaultDSSPComputationProps,
} from 'molstar/lib/mol-model-props/computed/secondary-structure/dssp.js';
import {
  computeHeadlessInteractions,
  describeInteractionThresholds,
  loadHeadlessStructure,
  type HeadlessLoadedStructure,
} from '@/engine/molstarCore';
import { mergePdbAnnotations, parsePdbText } from '@/domain/pdb';
import { computeHydrogens } from '@/tools/hydrogens';
import { addHydrogensToSource } from '@/domain/sourceTransform';
import { inferCovalentBondPairs } from '@/domain/bonds';
import type { AtomBond, SecondaryStructureCode } from '@/domain/atoms';
import { serializeAtomsToMmcif } from '@/commands/handlers/pymolOps';
import ref from '../../../tests/fixtures/scientific/reference.json';

const readFixture = (relPath: string): string => readFileSync(resolve(process.cwd(), relPath), 'utf8');

const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

const bondPairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

const hasBond = (bonds: ReadonlyArray<AtomBond>, key1: string, key2: string): boolean =>
  bonds.some((b) => (b.a === key1 && b.b === key2) || (b.a === key2 && b.b === key1));

const subsetOf = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  for (const x of a) if (!b.has(x)) return false;
  return true;
};

function memoized<T>(fn: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => {
    if (!p) p = fn();
    return p;
  };
}

const loadCa2 = memoized(() =>
  loadHeadlessStructure('1ca2', 'pdb', readFixture(ref.sources['1ca2.pdb'].path)),
);
const load193l = memoized(() =>
  loadHeadlessStructure('193l', 'pdb', readFixture(ref.sources['193l.pdb'].path)),
);
const loadHsg = memoized(() =>
  loadHeadlessStructure('1hsg', 'mmcif', readFixture(ref.sources['1hsg.cif'].path)),
);

describe('scientific regression on real PDB/mmCIF fixtures vs independent references', () => {
  it('chain-break hydrogenation on real 1UBQ (missing residues 20-25) matches Biopython geometry and amide templates', async () => {
    const ubqPath = ref.sources['1ubq.pdb'].path;
    const intactText = readFixture(ubqPath);
    const intact = await loadHeadlessStructure('ubq-intact', 'pdb', intactText);
    const [lo, hi] = ref.chain_break_1ubq.removed_resseq_range;
    const brokenText = intactText
      .split(/\r?\n/)
      .filter((line) => {
        if (!line.startsWith('ATOM')) return true;
        const resSeq = Number.parseInt(line.slice(22, 26), 10);
        return !(resSeq >= lo && resSeq <= hi);
      })
      .join('\n');
    const broken = await loadHeadlessStructure('ubq-broken', 'pdb', brokenText);
    const tolD = ref.tolerances.distance_angstrom;

    const atomAt = (s: HeadlessLoadedStructure, resSeq: number, name: string) => {
      const found = s.table.atoms.find((a) => a.chain === 'A' && a.resSeq === resSeq && a.name === name);
      expect(found, `A:${resSeq}:${name}`).toBeDefined();
      return found!;
    };

    // Independent Biopython C(prev)-N(next) distances (intact ~1.32 A vs broken ~9.84 A).
    const cn19_20 = dist(atomAt(intact, 19, 'C'), atomAt(intact, 20, 'N'));
    const cn25_26 = dist(atomAt(intact, 25, 'C'), atomAt(intact, 26, 'N'));
    expect(Math.abs(cn19_20 - ref.chain_break_1ubq.intact_cn_distances['19_20'])).toBeLessThan(tolD);
    expect(Math.abs(cn25_26 - ref.chain_break_1ubq.intact_cn_distances['25_26'])).toBeLessThan(tolD);
    expect(hasBond(intact.table.bonds, atomAt(intact, 19, 'C').key, atomAt(intact, 20, 'N').key)).toBe(true);

    const c19 = atomAt(broken, 19, 'C');
    const n26 = atomAt(broken, 26, 'N');
    const brokenCn = dist(c19, n26);
    expect(Math.abs(brokenCn - ref.chain_break_1ubq.broken_c19_n26_distance)).toBeLessThan(tolD);
    expect(brokenCn).toBeGreaterThan(2.5); // well outside peptide C–N range
    expect(hasBond(broken.table.bonds, c19.key, n26.key)).toBe(false);
    // Residues 20..25 are really absent from the loaded structure.
    for (let r = lo; r <= hi; r++) {
      expect(broken.table.atoms.some((a) => a.chain === 'A' && a.resSeq === r)).toBe(false);
    }

    // Per-residue reference expectations at key positions.
    const hPlacements = computeHydrogens(
      broken.table.atoms,
      broken.table.bonds, // AtomBond[] (key-based), matching production obj.bonds
      undefined,
      broken.valenceHints,
    );
    const hByParent = new Map<string, typeof hPlacements>();
    for (const h of hPlacements) {
      if (!hByParent.has(h.parentKey)) hByParent.set(h.parentKey, []);
      hByParent.get(h.parentKey)!.push(h);
    }
    for (const [resSeqStr, exp] of Object.entries(ref.chain_break_1ubq.expected)) {
      const nAtom = atomAt(broken, Number(resSeqStr), 'N');
      expect(nAtom.resn).toBe(exp.resn);
      const placed = hByParent.get(nAtom.key) ?? [];
      expect(placed.map((h) => h.name), `res ${resSeqStr} (${exp.resn}) H names`).toEqual(exp.names);
      for (const h of placed) expect(Math.abs(dist(h, nAtom) - 1.01)).toBeLessThan(0.002);
    }

    // Whole-chain invariant: in broken 1UBQ, ONLY chain A residue 1 (MET) is an
    // NH3+ N-terminus; every other non-PRO backbone N has exactly 1 amide H, PRO 0.
    const backboneNs = broken.table.atoms.filter((a) => a.isPolymer && a.name === 'N');
    expect(backboneNs.length).toBe(70); // 76 - 6 removed
    const multiHResidues: number[] = [];
    for (const n of backboneNs) {
      const names = (hByParent.get(n.key) ?? []).map((h) => h.name);
      if (n.resSeq === 1) {
        expect(names).toEqual(['H1', 'H2', 'H3']);
      } else if (n.resn === 'PRO') {
        expect(names, `PRO ${n.resSeq}`).toEqual([]);
      } else {
        expect(names, `${n.resn} ${n.resSeq}`).toEqual(['H']);
        if (names.length !== 1) multiHResidues.push(n.resSeq);
      }
    }
    expect(multiHResidues).toEqual([]);

    // Intact baseline: residue 26 is also amide (1 H); peptide connectivity unchanged.
    const intactH = computeHydrogens(intact.table.atoms, intact.table.bonds, undefined, intact.valenceHints);
    expect(intactH.filter((h) => h.parentKey === atomAt(intact, 26, 'N').key).map((h) => h.name)).toEqual(['H']);
    expect(intactH.filter((h) => h.parentKey === atomAt(intact, 1, 'N').key).map((h) => h.name)).toEqual([
      'H1',
      'H2',
      'H3',
      ]);
  });

  it('real altloc A/B in 193L match Biopython DisorderedAtom children and never bond across conformers', async () => {
    const loaded = await load193l();
    const refAtoms = ref.altloc_193l.atoms;
    const altA = loaded.table.atoms.filter((a) => a.altloc === 'A');
    const altB = loaded.table.atoms.filter((a) => a.altloc === 'B');
    expect(altA).toHaveLength(11);
    expect(altB).toHaveLength(11);
    expect(refAtoms.filter((r) => r.altloc === 'A')).toHaveLength(11);
    expect(refAtoms.filter((r) => r.altloc === 'B')).toHaveLength(11);
    expect(new Set(loaded.table.atoms.map((a) => a.altloc).filter(Boolean))).toEqual(new Set(['A', 'B']));

    const tolXyz = ref.tolerances.coordinate_angstrom;
    const tolOcc = ref.tolerances.occupancy;
    for (const r of refAtoms) {
      const matches = loaded.table.atoms.filter(
        (a) =>
          a.chain === r.chain &&
          a.resSeq === r.resSeq &&
          a.name === r.name &&
          a.altloc === r.altloc &&
          a.insCode === r.insCode,
      );
      expect(matches, `altloc atom ${r.chain}:${r.resSeq}:${r.name}:${r.altloc}`).toHaveLength(1);
      const a = matches[0]!;
      expect(a.resn).toBe(r.resn);
      expect(Math.hypot(a.x - r.x, a.y - r.y, a.z - r.z)).toBeLessThan(tolXyz);
      expect(Math.abs(a.occupancy - r.occupancy)).toBeLessThanOrEqual(tolOcc);
    }

    // Cross-altloc covalent bonds are absent from BOTH the Mol* runtime bond table
    // and a direct run of the distance-based covalent fallback.
    const tableCross = loaded.table.bonds.filter((b) => {
      const a1 = loaded.table.byKey.get(b.a)!;
      const a2 = loaded.table.byKey.get(b.b)!;
      return Boolean(a1.altloc && a2.altloc && a1.altloc !== a2.altloc);
    });
    expect(tableCross).toEqual([]);

    const geomPairs = inferCovalentBondPairs(loaded.table.atoms);
    const geomCross = geomPairs.filter(({ a, b }) => {
      const a1 = loaded.table.atoms[a]!;
      const a2 = loaded.table.atoms[b]!;
      return Boolean(a1.altloc && a2.altloc && a1.altloc !== a2.altloc);
    });
    expect(geomCross).toEqual([]);
    expect(geomPairs.length).toBeGreaterThan(500); // non-vacuous bond graph

    // Non-vacuity: cross-conformer A/B atom pairs sit at normal covalent bond
    // lengths (1.20–1.51 A, matching Biopython pair geometry) yet are not bonded,
    // whereas same-conformer A/A pairs at the same positions ARE bonded.
    const indexByKey = new Map(loaded.table.atoms.map((a, i) => [a.key, i] as const));
    const geomPairSet = new Set(geomPairs.map(({ a, b }) => (a < b ? `${a}|${b}` : `${b}|${a}`)));
    for (const p of ref.altloc_193l.pair_geometry) {
      const find = (name: string, altloc: string) => {
        const found = loaded.table.atoms.find(
          (a) => a.resSeq === p.resSeq && a.name === name && a.altloc === altloc,
        );
        expect(found, `${p.resSeq}:${name}:${altloc}`).toBeDefined();
        return found!;
      };
      const a1A = find(p.atom1, 'A');
      const a2A = find(p.atom2, 'A');
      const a2B = find(p.atom2, 'B');

      expect(hasBond(loaded.table.bonds, a1A.key, a2A.key)).toBe(true);
      expect(Math.abs(dist(a1A, a2A) - p.same_conformer_A_dist)).toBeLessThan(tolXyz);

      const crossDist = dist(a1A, a2B);
      expect(Math.abs(crossDist - p.cross_conformer_AB_dist)).toBeLessThan(tolXyz);
      expect(crossDist).toBeLessThan(1.8); // would bond on distance alone
      expect(hasBond(loaded.table.bonds, a1A.key, a2B.key)).toBe(false);

      const i1 = indexByKey.get(a1A.key)!;
      const i2 = indexByKey.get(a2B.key)!;
      const idxKey = i1 < i2 ? `${i1}|${i2}` : `${i2}|${i1}`;
      expect(geomPairSet.has(idxKey)).toBe(false);
    }
  });

  it('partial DSSP / HELIX-SHEET on 1CA2 matches Biopython MMCIF2Dict annotations and preserves unannotated DSSP per residue', async () => {
    const pdbText = readFixture(ref.sources['1ca2.pdb'].path);
    const precheck = parsePdbText(pdbText);

    // 1) Independent Biopython MMCIF2Dict (_struct_conf HELX_P + _struct_sheet_range)
    //    reference vs TS fixed-column HELIX/SHEET parser: exact key & value match.
    const bioSs = ref.ss_1ca2.ssByResidue as Record<string, string>;
    expect(Object.keys(bioSs)).toHaveLength(101);
    expect(precheck.ssByResidue.size).toBe(101);
    for (const [key, code] of Object.entries(bioSs)) {
      expect(precheck.ssByResidue.get(key), key).toBe(code);
    }
    for (const key of precheck.ssByResidue.keys()) expect(key in bioSs).toBe(true);
    expect(Object.values(bioSs).filter((v) => v === 'H')).toHaveLength(42);
    expect(Object.values(bioSs).filter((v) => v === 'S')).toHaveLength(59);

    // 2) Explicit Mol* Kabsch-Sander DSSP per atomic unit (bypassing 'auto' mode
    //    which prefers deposited records for the whole model) so we can test
    //    mergePdbAnnotations directly on genuine DSSP flags.
    const loaded = await loadCa2();
    const helixMask =
      SecondaryStructureType.SecondaryStructureDssp.H |
      SecondaryStructureType.SecondaryStructureDssp.G |
      SecondaryStructureType.SecondaryStructureDssp.I;
    const betaMask =
      SecondaryStructureType.SecondaryStructureDssp.E |
      SecondaryStructureType.SecondaryStructureDssp.B;

    const dsspByResKey = new Map<string, SecondaryStructureCode>();
    for (const unit of loaded.structure.units) {
      if (!Unit.isAtomic(unit)) continue;
      const u = unit as Unit.Atomic;
      const dssp = await computeUnitDSSP(u, DefaultDSSPComputationProps);
      for (let i = 0; i < u.elements.length; i++) {
        const el = u.elements[i]!;
        const loc = StructureElement.Location.create(loaded.structure, u, el);
        const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
        const resSeq = Number(StructureProperties.residue.auth_seq_id(loc));
        const insRaw = String(StructureProperties.residue.pdbx_PDB_ins_code(loc) ?? '');
        const insCode = insRaw && insRaw !== '.' && insRaw !== '?' ? insRaw.trim() : '';
        const rIdx = u.residueIndex[el]!;
        const flag = dssp.type[dssp.getIndex(rIdx)]!;
        const code: SecondaryStructureCode = (flag & helixMask) !== 0 ? 'H' : (flag & betaMask) !== 0 ? 'S' : '';
        dsspByResKey.set(`${chain}|${resSeq}${insCode}`, code);
      }
    }

    const rawWithDssp = loaded.rawAtoms.map((a) => ({
      ...a,
      ss: (dsspByResKey.get(`${a.chain}|${a.resSeq}${a.insCode}`) ?? '') as SecondaryStructureCode,
    }));
    expect(rawWithDssp.filter((a) => a.isPolymer && a.name === 'CA')).toHaveLength(
      ref.dssp_1ca2.polymer_ca_residue_count,
    );

    const merged = mergePdbAnnotations(rawWithDssp, precheck);
    const mismatches: string[] = [];
    for (let i = 0; i < merged.length; i++) {
      const m = merged[i]!;
      const input = rawWithDssp[i]!;
      const key = `${m.chain}|${m.resSeq}${m.insCode}`;
      const expected = precheck.ssByResidue.has(key) ? precheck.ssByResidue.get(key) : input.ss || '';
      if (m.ss !== expected) mismatches.push(`${key}: got ${m.ss}, expected ${expected}`);
    }
    expect(mismatches).toEqual([]);

    // The 19 PDB-unannotated residues where DSSP says H/S must all survive merge.
    const unannotatedHsKeys = ref.dssp_1ca2.unannotated_hs_residue_keys;
    expect(unannotatedHsKeys).toHaveLength(19);
    for (const key of unannotatedHsKeys) {
      expect(precheck.ssByResidue.has(key)).toBe(false);
      const dsspCode = dsspByResKey.get(key);
      expect(dsspCode === 'H' || dsspCode === 'S').toBe(true);
      const cas = merged.filter(
        (m) => `${m.chain}|${m.resSeq}${m.insCode}` === key && m.name === 'CA',
      );
      expect(cas).toHaveLength(1);
      expect(cas[0]!.ss).toBe(dsspCode);
    }

    // Non-vacuity: the old chain-level lookup would have wiped 139 atoms' H/S here.
    const chainsWithPdbSs = new Set([...precheck.ssByResidue.keys()].map((k) => k.split('|')[0]!));
    let wipedByOldLogic = 0;
    for (const a of rawWithDssp) {
      const oldSs = chainsWithPdbSs.has(a.chain)
        ? (precheck.ssByResidue.get(`${a.chain}|${a.resSeq}${a.insCode}`) ?? '')
        : a.ss || '';
      if ((a.ss === 'H' || a.ss === 'S') && oldSs === '' && !precheck.ssByResidue.has(`${a.chain}|${a.resSeq}${a.insCode}`)) {
        wipedByOldLogic++;
      }
    }
    expect(wipedByOldLogic).toBe(139);
  });

  it('1CA2 Zn metal coordination and NCI cutoff policy match Biopython neighbors and reference counts', async () => {
    const loaded = await loadCa2();
    const zr = ref.metal_1ca2.zn;
    const zn = loaded.table.atoms.find(
      (a) => a.chain === zr.chain && a.resSeq === zr.resSeq && a.resn === zr.resn && a.name === zr.name,
    )!;
    expect(zn).toBeDefined();
    expect(zn.key).toBe('A:262:ZN:ZN');
    const tolD = ref.tolerances.distance_angstrom;

    // Independent Biopython NeighborSearch 4.0 A neighbors match our coordinates
    // and form the exact same 4.0 A geometric neighborhood.
    const bioNeighbors = ref.metal_1ca2.neighbors_within_4A_biopython;
    expect(bioNeighbors).toHaveLength(14);
    const bioByKey = new Map<string, { distance: number; name: string }>();
    for (const n of bioNeighbors) {
      const atom = loaded.table.atoms.find(
        (a) => a.chain === n.chain && a.resSeq === n.resSeq && a.resn === n.resn && a.name === n.name,
      );
      expect(atom, `bio neighbor ${n.name} ${n.resSeq}`).toBeDefined();
      const d = dist(zn, atom!);
      expect(Math.abs(d - n.distance)).toBeLessThan(tolD);
      expect(d).toBeLessThanOrEqual(4.0 + 1e-6);
      bioByKey.set(atom!.key, { distance: n.distance, name: n.name });
    }
    const geomWithin4A = new Set(
      loaded.table.atoms
        .filter((a) => a.key !== zn.key && dist(a, zn) <= 4.0 + 1e-6)
        .map((a) => a.key),
    );
    expect(geomWithin4A).toEqual(new Set(bioByKey.keys()));

    const loadedMap = new Map([['1ca2', loaded]]);
    const ligMap = new Map([['1ca2', new Set([zn.key])]]);
    const partnerSets = new Map<number, Set<string>>();
    const expectedCounts = ref.molstar_nci_reference.zn_1ca2_metal_coordination_counts as Record<string, number>;
    for (const cut of [2.0, 2.5, 3.0, 4.0]) {
      const inter = await computeHeadlessInteractions(loadedMap, ligMap, cut);
      const metal = inter.filter((i) => i.category === 'Metal Coordination');
      expect(metal).toHaveLength(expectedCounts[cut.toFixed(1)]!);
      expect(metal.every((i) => i.ligandKey === zn.key)).toBe(true);
      partnerSets.set(cut, new Set(metal.map((i) => i.partnerKey)));

      // Every coordinating partner must be a Biopython ≤4 A neighbor with matching distance.
      for (const m of metal) {
        const bio = bioByKey.get(m.partnerKey);
        expect(bio, `metal partner ${m.partnerKey} in Biopython neighbors`).toBeDefined();
        expect(Math.abs(m.distance - bio!.distance)).toBeLessThan(tolD);
        expect(m.distance).toBeLessThanOrEqual(Math.min(cut, 3.0) + 1e-3);
      }
    }

    // Exact coordinating ligand set at cutoffs ≥2.5 A (HIS94 NE2, HIS96 NE2, HIS119 ND1, HOH263 O).
    const expectedCoordinating = new Set(ref.metal_1ca2.expected_coordinating_keys);
    for (const cut of [2.5, 3.0, 4.0]) expect(partnerSets.get(cut)).toEqual(expectedCoordinating);
    expect(partnerSets.get(2.0)!.size).toBe(2);
    expect(subsetOf(partnerSets.get(2.0)!, partnerSets.get(2.5)!)).toBe(true);
    expect(subsetOf(partnerSets.get(2.5)!, partnerSets.get(3.0)!)).toBe(true);
    expect(subsetOf(partnerSets.get(3.0)!, partnerSets.get(4.0)!)).toBe(true);

    // Chemical selectivity beyond pure distance: Biopython 4 A neighbors that are
    // NOT coordinating ligands must be excluded even when inside the cutoff.
    for (const [key, info] of bioByKey) {
      if (expectedCoordinating.has(key)) continue;
      // Includes ring carbons closer than 3.0 A (e.g. HIS119 CE1 at 2.719 A).
      if (info.name.startsWith('C') && info.distance < 3.0) {
        expect(partnerSets.get(4.0)!.has(key)).toBe(false);
      }
      expect(partnerSets.get(4.0)!.has(key)).toBe(false);
    }

    // Reported thresholds match the provider caps actually used in computation.
    const caps = (cut: number) =>
      new Map(describeInteractionThresholds(cut).map((t) => [t.provider, t]));
    expect(caps(10).get('metal-coordination')).toMatchObject({ enabled: true, distanceMax: 3 });
    expect(caps(10).get('hydrogen-bonds')).toMatchObject({ enabled: true, distanceMax: 3.5 });
    expect(caps(10).get('hydrophobic')).toMatchObject({ enabled: true, distanceMax: 4 });
    expect(caps(10).get('weak-hydrogen-bonds')).toMatchObject({ enabled: false, distanceMax: null });
    expect(caps(2.5).get('metal-coordination')?.distanceMax).toBe(2.5);
    expect(caps(2.5).get('hydrogen-bonds')?.distanceMax).toBe(2.5);
  });

  it('1Hsg mmCIF MK1 hydrogen bonds and hydrophobic NCI cutoffs match Biopython N/O pairs and cutoff caps', async () => {
    const loaded = await loadHsg();
    const mk1Keys = new Set(loaded.table.atoms.filter((a) => a.resn === 'MK1').map((a) => a.key));
    const organicKeys = new Set(loaded.table.atoms.filter((a) => a.isOrganic).map((a) => a.key));
    expect(mk1Keys.size).toBe(45);
    expect(organicKeys).toEqual(mk1Keys);

    const cand = ref.hydrogen_bond_1hsg.candidate_pairs_within_3_5A as Record<string, number>;
    const bioPairKeys = new Set(Object.keys(cand));
    expect(bioPairKeys.size).toBe(15);
    expect(ref.hydrogen_bond_1hsg.ligand_no_count).toBe(9);

    const loadedMap = new Map([['1hsg', loaded]]);
    const ligMap = new Map([['1hsg', mk1Keys]]);
    const hbCounts = ref.molstar_nci_reference['1hsg_ligand_hydrogen_bond_counts'] as Record<string, number>;
    const hpCounts = ref.molstar_nci_reference['1hsg_ligand_hydrophobic_counts'] as Record<string, number>;

    const hbPairsByCut = new Map<number, Set<string>>();
    const hpPairsByCut = new Map<number, Set<string>>();
    for (const cut of [2.5, 3.0, 3.5, 4.0]) {
      const inter = await computeHeadlessInteractions(loadedMap, ligMap, cut);
      const hb = inter.filter((i) => i.category === 'Hydrogen Bond');
      const hp = inter.filter((i) => i.category === 'Hydrophobic Contact');
      expect(hb, `H-bond count at cutoff ${cut}`).toHaveLength(hbCounts[cut.toFixed(1)]!);
      expect(hp, `hydrophobic count at cutoff ${cut}`).toHaveLength(hpCounts[cut.toFixed(1)]!);
      hbPairsByCut.set(cut, new Set(hb.map((h) => bondPairKey(h.ligandKey, h.partnerKey))));
      hpPairsByCut.set(cut, new Set(hp.map((h) => bondPairKey(h.ligandKey, h.partnerKey))));

      // Reported interacting atom keys are N/O pairs and belong to the ligand/protein split.
      for (const h of hb) {
        expect(ligMap.get('1hsg')!.has(h.ligandKey)).toBe(true);
        expect(h.partnerFeatureKeys).toEqual([h.partnerKey]);
        const partnerElem = loaded.table.byKey.get(h.partnerKey)?.elem.toUpperCase();
        expect(partnerElem === 'N' || partnerElem === 'O').toBe(true);
        // distanceMax is capped at min(cutoff, 3.5) even when caller passes 4.0.
        expect(h.distance).toBeLessThanOrEqual(Math.min(cut, 3.5) + 1e-6);
      }
    }

    // Exact pair-set agreement with Biopython N/O ≤3.5 A reference at 3.5 and 4.0 A.
    for (const cut of [3.5, 4.0]) {
      expect(hbPairsByCut.get(cut)).toEqual(bioPairKeys);
    }
    // Distance agreement for every pair (independent geometry cross-check).
    const inter35 = await computeHeadlessInteractions(loadedMap, ligMap, 3.5);
    for (const h of inter35.filter((i) => i.category === 'Hydrogen Bond')) {
      const refD = cand[bondPairKey(h.ligandKey, h.partnerKey)];
      expect(refD, `Biopython distance for ${h.ligandKey}..${h.partnerKey}`).toBeDefined();
      expect(Math.abs(h.distance - refD!)).toBeLessThan(ref.tolerances.distance_angstrom);
    }

    // Monotonic cutoff behavior (non-widening of distanceMax keeps 3.5 == 4.0 for H-bonds).
    expect(hbPairsByCut.get(2.5)!.size).toBe(0);
    expect(subsetOf(hbPairsByCut.get(3.0)!, hbPairsByCut.get(3.5)!)).toBe(true);
    expect(subsetOf(hbPairsByCut.get(3.5)!, hbPairsByCut.get(4.0)!)).toBe(true);
    expect(subsetOf(hpPairsByCut.get(3.5)!, hpPairsByCut.get(4.0)!)).toBe(true);
    expect(hpPairsByCut.get(3.0)!.size).toBe(0);
  });

  it('real mmCIF fixture (1crn.cif) survives mmCIF serialization and h_add row rewriting round-trip', async () => {
    const cifText = readFixture('services/tmol/fixtures/1crn.cif');
    const loaded = await loadHeadlessStructure('1crn', 'mmcif', cifText);
    const serialized = serializeAtomsToMmcif(loaded.table.atoms, loaded.table.bonds);
    const reparsed = await loadHeadlessStructure('1crn-re', 'mmcif', serialized);

    expect(reparsed.table.atoms).toHaveLength(loaded.table.atoms.length);
    for (const a of loaded.table.atoms) {
      const b = reparsed.table.byKey.get(a.key);
      expect(b, a.key).toBeDefined();
      expect(dist(a, b!)).toBeLessThan(ref.tolerances.coordinate_angstrom);
    }
    const pairSet = (list: ReadonlyArray<AtomBond>) => new Set(list.map((b) => bondPairKey(b.a, b.b)));
    expect(pairSet(reparsed.table.bonds)).toEqual(pairSet(loaded.table.bonds));

    const placements = computeHydrogens(
      reparsed.table.atoms,
      reparsed.table.bonds,
      undefined,
      reparsed.valenceHints,
    );
    expect(placements.length).toBeGreaterThan(0);
    const rewritten = addHydrogensToSource('mmcif', serialized, placements);
    expect(rewritten.added).toBe(placements.length);
    const withH = await loadHeadlessStructure('1crn-h', 'mmcif', rewritten.text);
    expect(withH.table.atoms.length).toBe(reparsed.table.atoms.length + placements.length);
  });
});
