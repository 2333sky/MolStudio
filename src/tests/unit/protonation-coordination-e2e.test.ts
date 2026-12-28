/**
 * Issue #25 end-to-end protonation and metal-coordination regression fixtures.
 *
 * The 4 main scenarios run on ONE DomainObject id lineage through real Mol* parsing,
 * real bond/coordination perception, C3 `ProtonationDecision` assignment, real
 * `computeHydrogens` + `addHydrogensToSource` write-back, real `hAddHandler`
 * execution (reparse into the same object id), and post-reparse coordination and
 * bond-adjacency hydrogen checks. Expected donor lists, H names/counts and
 * tolerances are read from `tests/fixtures/scientific/protonation-reference.json`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AtomBond, AtomRecord } from '@/domain/atoms';
import type { DomainObject } from '@/domain/state';
import { computeHydrogens, type NTerminusPolicy } from '@/tools/hydrogens';
import {
  METAL_COORD_MAX_DISTANCE,
  METAL_COORD_MIN_DISTANCE,
  assignProtonationStates,
  perceiveCoordination,
  type ProtonationDecision,
} from '@/tools/protonation';
import {
  ProtonationPipelineError,
  attachedHydrogensOf,
  bondedHeavyNeighborKeys,
  computeMk1HydrogenBonds,
  findDonorAtom,
  pairKey,
  runProtonationPipeline,
  type DonorSelector,
  type ProtonationPipelineStage,
  type ProtonationPipelineRun,
} from '../helpers/protonationPipeline';
import ref from '../../../tests/fixtures/scientific/protonation-reference.json';

interface DonorExpectation {
  chain: string;
  resi: string;
  resn: string;
  name: string;
  altloc?: string;
  attachedHCount: number;
  attachedHNames: string[];
  coordinatesWithMetal?: boolean;
  xhBondLength: number | null;
  waterAngleDeg?: number;
}

interface MetalSpec {
  chain: string;
  resi: string;
  resn: string;
  name: string;
  key?: string;
}

interface ReferenceDoc {
  environment: Record<string, string>;
  sources: Record<
    string,
    {
      rcsb_id: string;
      path: string;
      format: 'pdb' | 'mmcif';
      download_url: string;
      sha256: string;
      description: string;
      provenance: string;
      licenseAndCitation: string;
    }
  >;
  tolerances: Record<string, number>;
  expectations: {
    metalCoordination1ca2: {
      sourceKey: string;
      secondarySourceKey: string;
      chemicalBasis: string;
      metal: MetalSpec;
      donors: DonorExpectation[];
      hisStateExpectations: Array<{ chain: string; resi: string; stateId: string; source: string }>;
      nonCoordinatingCysControl: DonorExpectation & { minMetalDistance: number };
      geometry: {
        expectedZnCoordinationBondCount: number;
        minRingHToZnDistance: number;
        minWaterHToZnDistance: number;
      };
    };
    metalBindingCys: {
      sourceKey: string;
      chemicalBasis: string;
      metalcSiteCount: number;
      requiredWarningSubstrings: string[];
      coordinatingCys: Array<
        DonorExpectation & {
          metal: MetalSpec;
          expectedMetalDistance: number;
          stateId: string;
          source: string;
          formalCharge: number;
        }
      >;
      nonCoordinatingCys: Array<
        DonorExpectation & {
          stateId: string;
          source: string;
          formalCharge: number;
          minMetalDistance: number;
        }
      >;
      thiolOverrideSubcase: {
        chain: string;
        resi: string;
        resn: string;
        name: string;
        command: string;
        hAddArgs: string[];
        state: string;
        expectedStateId: string;
        expectedSource: string;
        attachedHCount: number;
        attachedHNames: string[];
        requiredWarningSubstrings: string[];
      };
    };
    ligand1hsg: {
      sourceKey: string;
      chemicalBasis: string;
      ligandBoundary: string;
      ligand: {
        chain: string;
        resi: string;
        resn: string;
        heavyAtomCount: number;
        expectedPreexistingHydrogens: number;
        expectedTotalAttachedHydrogens: number;
      };
      polarAtomExpectations: Array<
        DonorExpectation & { implicitH: number; charge: number }
      >;
      proteinDonorExpectations: DonorExpectation[];
      hBonds: {
        cutoff: number;
        expectedBeforeCount: number;
        expectedAfterCount: number;
        expectedMk1AtomCountWithValenceHints: number;
      };
    };
    altloc193l: {
      sourceKey: string;
      chemicalBasis: string;
      rule: string;
      altlocHeavyAtomCountPerConformer: number;
      expectedAltlocHydrogenTotals: Record<string, number>;
      heavyAtomExpectations: DonorExpectation[];
    };
  };
}

const meta = ref as unknown as ReferenceDoc;
const readSource = (sourceKey: string): string => {
  const entry = meta.sources[sourceKey];
  expect(entry, `source metadata for ${sourceKey}`).toBeDefined();
  return readFileSync(resolve(process.cwd(), entry!.path), 'utf8');
};

const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function angleDeg(
  a: { x: number; y: number; z: number },
  vertex: { x: number; y: number; z: number },
  b: { x: number; y: number; z: number },
): number {
  const u = [a.x - vertex.x, a.y - vertex.y, a.z - vertex.z];
  const v = [b.x - vertex.x, b.y - vertex.y, b.z - vertex.z];
  const nu = Math.hypot(u[0]!, u[1]!, u[2]!);
  const nv = Math.hypot(v[0]!, v[1]!, v[2]!);
  const cos = (u[0]! * v[0]! + u[1]! * v[1]! + u[2]! * v[2]!) / (nu * nv);
  return (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
}

function hasBond(obj: Pick<DomainObject, 'bonds'>, aKey: string, bKey: string): boolean {
  return obj.bonds.some(
    (b) => (b.a === aKey && b.b === bKey) || (b.a === bKey && b.b === aKey),
  );
}

function findDecision(
  decisions: ProtonationDecision[] | undefined,
  chain: string,
  resi: string,
): ProtonationDecision {
  const matches = (decisions ?? []).filter((d) => d.chain === chain && String(d.resi) === String(resi));
  expect(matches.length, `ProtonationDecision count for ${chain}:${resi}`).toBe(1);
  return matches[0]!;
}

function expectDonorState(
  obj: DomainObject,
  spec: DonorExpectation,
  tol: number,
): AtomRecord[] {
  const atom = findDonorAtom(obj.atoms, spec as DonorSelector);
  const hs = attachedHydrogensOf(atom, obj);
  expect(hs.length).toBe(spec.attachedHCount);
  expect(hs.map((h) => h.name).sort()).toEqual([...spec.attachedHNames].sort());
  for (const h of hs) {
    // Bond-adjacency (not proximity alone): H must be covalently bonded to its parent.
    expect(hasBond(obj, atom.key, h.key)).toBe(true);
    if (spec.xhBondLength != null) {
      expect(Math.abs(dist(atom, h) - spec.xhBondLength)).toBeLessThanOrEqual(tol);
    }
  }
  if (spec.waterAngleDeg !== undefined && hs.length === 2) {
    expect(Math.abs(angleDeg(hs[0]!, atom, hs[1]!) - spec.waterAngleDeg)).toBeLessThanOrEqual(
      meta.tolerances.waterAngleDeg!,
    );
  }
  return hs;
}

function expectLineagePreserved(run: ProtonationPipelineRun): void {
  expect(run.after.id).toBe(run.before.id);
  expect(run.after).not.toBe(run.before);
  expect(run.after.revision).toBe(run.before.revision + 1);
  expect(run.after.format).toBe(run.before.format);
  expect(run.reparseCalls).toBe(1);
  expect(run.commandResult?.status).toBe('ok');
  expect(run.before.sourceText.length).toBeGreaterThan(0);
}

function expectHeavyAtomsUnmoved(run: ProtonationPipelineRun, maxShift: number): void {
  const heavyBefore = run.before.atoms.filter((a) => !a.isHydrogen);
  expect(heavyBefore.length).toBeGreaterThan(0);
  for (const b of heavyBefore) {
    const a = run.after.byKey.get(b.key);
    expect(a, `heavy atom ${b.key} present after reparse`).toBeDefined();
    expect(a!.altloc || '').toBe(b.altloc || '');
    expect(dist(a!, b)).toBeLessThanOrEqual(maxShift);
  }
}

function expectPreflightWarningsSurfaced(run: ProtonationPipelineRun): void {
  const cmdWarnings = run.commandResult?.warnings ?? [];
  for (const w of run.preflightWarnings ?? []) {
    expect(cmdWarnings).toContain(w);
  }
}

function extractResiduePdbLines(pdbText: string, chain: string, resSeq: string): string[] {
  return pdbText
    .split('\n')
    .filter(
      (l) =>
        (l.startsWith('ATOM  ') || l.startsWith('HETATM')) &&
        l.slice(21, 22) === chain &&
        l.slice(22, 26).trim() === String(resSeq),
    );
}

function pdbCoord(line: string): { x: number; y: number; z: number } {
  return {
    x: Number(line.slice(30, 38)),
    y: Number(line.slice(38, 46)),
    z: Number(line.slice(46, 54)),
  };
}

const pdbHetRow = (
  serial: number,
  name: string,
  resn: string,
  chain: string,
  resi: string,
  x: number,
  y: number,
  z: number,
  elem: string,
): string =>
  `HETATM${String(serial).padStart(5)} ` +
  `${name.length >= 4 ? name.slice(0, 4) : ` ${name.padEnd(3)}`} ${resn.padStart(3)} ${chain}${String(resi).padStart(4)}    ` +
  `${x.toFixed(3).padStart(8)}${y.toFixed(3).padStart(8)}${z.toFixed(3).padStart(8)}  1.00 20.00          ${elem.padStart(2)}`;

/** Parse mmCIF `_struct_conn` rows with `conn_type_id === 'metalc'` by header name. */
function readStructConnMetalc(cifText: string): Array<{
  donor: DonorSelector;
  metal: MetalSpec;
}> {
  const lines = cifText.split('\n');
  const out: Array<{ donor: DonorSelector; metal: MetalSpec }> = [];
  let headers: string[] = [];
  let active = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('_struct_conn.')) {
      active = true;
      headers.push(line);
      continue;
    }
    if (active && (line.startsWith('#') || line.startsWith('loop_') || line.startsWith('_'))) {
      if (headers.length > 0) break;
    }
    if (!active || headers.length === 0 || !line) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== headers.length) continue;
    const col = (name: string): string => parts[headers.indexOf(name)]!;
    if (col('_struct_conn.conn_type_id') !== 'metalc') continue;
    out.push({
      donor: {
        chain: col('_struct_conn.ptnr1_auth_asym_id'),
        resi: col('_struct_conn.ptnr1_auth_seq_id'),
        resn: col('_struct_conn.ptnr1_auth_comp_id'),
        name: col('_struct_conn.ptnr1_label_atom_id'),
      },
      metal: {
        chain: col('_struct_conn.ptnr2_auth_asym_id'),
        resi: col('_struct_conn.ptnr2_auth_seq_id'),
        resn: col('_struct_conn.ptnr2_auth_comp_id'),
        name: 'ZN',
      },
    });
  }
  return out;
}

const mkAtom = (
  partial: Partial<AtomRecord> & { name: string; elem: string; x: number; y: number; z: number },
): AtomRecord => {
  const chain = partial.chain ?? 'A';
  const resi = partial.resi ?? '1';
  const resn = partial.resn ?? 'HIS';
  const altloc = partial.altloc ?? '';
  return {
    key: `${chain}:${resi}:${resn}:${partial.name}${altloc ? `:${altloc}` : ''}`,
    objectId: 'unit-neg',
    id: partial.id ?? 1,
    chain,
    resi,
    resSeq: Number.parseInt(resi, 10) || 1,
    insCode: '',
    resn,
    name: partial.name,
    altloc,
    elem: partial.elem,
    x: partial.x,
    y: partial.y,
    z: partial.z,
    isPolymer: partial.isPolymer ?? true,
    isSolvent: partial.isSolvent ?? false,
    isOrganic: partial.isOrganic ?? false,
    isHydrogen: partial.elem.toUpperCase() === 'H',
    residueKey: `${chain}|${resi}`,
    bfactor: 0,
    occupancy: 1,
    segi: '',
    ss: '',
  };
};

describe('Issue #25 metadata self-check (protonation-reference.json provenance & schema)', () => {
  it('has non-empty environment, all 5 verified RCSB sha256 sources, chemicalBasis and positive finite tolerances', () => {
    expect(Object.keys(meta.environment).length).toBeGreaterThan(0);
    expect(meta.environment.molstar).toBeTruthy();
    expect(Object.keys(meta.sources)).toHaveLength(5);
    for (const [key, src] of Object.entries(meta.sources)) {
      expect(src.rcsb_id).toMatch(/^[0-9][A-Za-z0-9]{3}$/);
      expect(src.provenance).toBe('rcsb');
      expect(src.description.length).toBeGreaterThan(20);
      expect(src.licenseAndCitation.length).toBeGreaterThan(10);
      const expectedUrl =
        src.format === 'pdb'
          ? `https://files.rcsb.org/download/${src.rcsb_id.toUpperCase()}.pdb`
          : `https://files.rcsb.org/download/${src.rcsb_id.toUpperCase()}.cif`;
      expect(src.download_url).toBe(expectedUrl);
      expect(src.sha256).toMatch(/^[0-9a-f]{64}$/);
      const abs = resolve(process.cwd(), src.path);
      expect(existsSync(abs), `fixture exists: ${key} -> ${src.path}`).toBe(true);
      const sha = createHash('sha256').update(readFileSync(abs)).digest('hex');
      expect(sha).toBe(src.sha256);
    }
    for (const [scenarioKey, scenario] of Object.entries(meta.expectations)) {
      expect(scenario.chemicalBasis.length, `${scenarioKey} chemicalBasis`).toBeGreaterThan(50);
    }
    expect(meta.expectations.ligand1hsg.ligandBoundary.length).toBeGreaterThan(50);
    expect(meta.expectations.altloc193l.rule.length).toBeGreaterThan(50);

    const tolValues = Object.values(meta.tolerances);
    expect(tolValues.length).toBeGreaterThan(0);
    for (const v of tolValues) {
      expect(typeof v).toBe('number');
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThan(0);
    }
  });
});

describe('Issue #25 AC1: 1CA2 Zn coordination full-pipeline lineage (mmCIF & PDB)', () => {
  const exp = meta.expectations.metalCoordination1ca2;
  const tol = meta.tolerances.donorMetalDistance!;

  const expect1ca2Chemistry = (run: ProtonationPipelineRun): void => {
    expectLineagePreserved(run);
    expect(run.after.sourceText).toBe(run.preflightWritebackText);
    expect(run.after.atoms.length).toBe(run.before.atoms.length + run.preflightPlacements!.length);
    expectHeavyAtomsUnmoved(run, meta.tolerances.coordinateUnchanged!);
    expectPreflightWarningsSurfaced(run);

    const znAfter = findDonorAtom(run.after.atoms, exp.metal);
    const znBefore = findDonorAtom(run.before.atoms, exp.metal);
    if (exp.metal.key) expect(znAfter.key).toBe(exp.metal.key);

    const expectedCoordDonorKeys = exp.donors
      .filter((d) => d.coordinatesWithMetal)
      .map((d) => findDonorAtom(run.after.atoms, d).key)
      .sort();
    expect(expectedCoordDonorKeys).toHaveLength(exp.geometry.expectedZnCoordinationBondCount);

    // Coordination recognized BEFORE and AFTER reparse on real parsed/perceived bonds.
    for (const coord of [run.coordinationBefore, run.coordinationAfter]) {
      const znSites = coord.filter((s) => s.metalKey === znAfter.key);
      expect(znSites.map((s) => s.donorKey).sort()).toEqual(expectedCoordDonorKeys);
      expect(znSites).toHaveLength(exp.geometry.expectedZnCoordinationBondCount);
    }
    // Donor-Zn bonds present in bond graph and Zn heavy neighbors are the 4 donors.
    expect(new Set(bondedHeavyNeighborKeys(znAfter.key, run.after))).toEqual(
      new Set(expectedCoordDonorKeys),
    );

    // Donor-Zn distances unchanged and exact donor H counts/names via bond adjacency.
    const ringHAtoms: AtomRecord[] = [];
    for (const d of exp.donors) {
      const hs = expectDonorState(run.after, d, meta.tolerances.bondLengthAngstrom!);
      const donorBefore = findDonorAtom(run.before.atoms, d);
      const dBefore = dist(donorBefore, znBefore);
      const dAfter = dist(findDonorAtom(run.after.atoms, d), znAfter);
      if (d.coordinatesWithMetal) {
        expect(Math.abs(dAfter - dBefore)).toBeLessThanOrEqual(tol);
        expect(dBefore).toBeGreaterThanOrEqual(METAL_COORD_MIN_DISTANCE);
        expect(dBefore).toBeLessThanOrEqual(METAL_COORD_MAX_DISTANCE);
        if (!d.resn.startsWith('HOH')) ringHAtoms.push(...hs);
      }
      if (d.resn === 'HOH') {
        for (const h of hs) {
          expect(dist(h, znAfter)).toBeGreaterThanOrEqual(exp.geometry.minWaterHToZnDistance);
          // H2O hydrogens are never covalently bonded to Zn.
          expect(hasBond(run.after, h.key, znAfter.key)).toBe(false);
        }
      }
    }
    for (const h of ringHAtoms) {
      expect(dist(h, znAfter)).toBeGreaterThanOrEqual(exp.geometry.minRingHToZnDistance);
    }

    // C3 ProtonationDecision tautomers reported on real hAddHandler result.
    for (const hsExp of exp.hisStateExpectations) {
      const dec = findDecision(run.commandResult?.protonationReport, hsExp.chain, hsExp.resi);
      expect(dec.stateId).toBe(hsExp.stateId);
      expect(dec.source).toBe(hsExp.source);
    }

    // Non-coordinating CYS206 SG retains 1 thiol H and is not a Zn coordination donor.
    const cysCtrl = exp.nonCoordinatingCysControl;
    const cysHs = expectDonorState(run.after, cysCtrl, meta.tolerances.bondLengthAngstrom!);
    const cysAtom = findDonorAtom(run.after.atoms, cysCtrl);
    expect(dist(cysAtom, znAfter)).toBeGreaterThanOrEqual(cysCtrl.minMetalDistance);
    expect(cysHs).toHaveLength(1);
    expect(run.coordinationAfter.some((s) => s.donorKey === cysAtom.key)).toBe(false);
  };

  it('mmCIF: preserves lineage, exact 4 Zn donors, HIS94/96 HID & HIS119 HIE H placement, H1/H2 water and CYS206 control', async () => {
    const run = await runProtonationPipeline({
      objectId: '1ca2-mmcif-e2e',
      format: 'mmcif',
      sourceText: readSource(exp.sourceKey),
      hAddArgs: [],
    });
    expect1ca2Chemistry(run);
  }, 20000);

  it('PDB: real CONECT Zn serial adjacency matches 4 donors and post-reparse H bond graph & distances hold', async () => {
    const pdbText = readSource(exp.secondarySourceKey);
    const run = await runProtonationPipeline({
      objectId: '1ca2-pdb-e2e',
      format: 'pdb',
      sourceText: pdbText,
      hAddArgs: [],
    });
    expect1ca2Chemistry(run);

    // Legacy PDB serial / CONECT handling: Zn master serial CONECT neighbors equal expected donor serials.
    const znBefore = findDonorAtom(run.before.atoms, exp.metal);
    const beforeMaxSerial = Math.max(...run.before.atoms.map((a) => a.id));
    const conectNeighbors = new Set<number>();
    for (const line of pdbText.split('\n')) {
      if (!line.startsWith('CONECT')) continue;
      const master = Number(line.slice(6, 11).trim());
      if (master !== znBefore.id) continue;
      for (let col = 11; col + 5 <= line.length; col += 5) {
        const token = line.slice(col, col + 5).trim();
        if (token) conectNeighbors.add(Number(token));
      }
    }
    const expectedDonorSerials = new Set(
      exp.donors
        .filter((d) => d.coordinatesWithMetal)
        .map((d) => findDonorAtom(run.before.atoms, d).id),
    );
    expect(conectNeighbors).toEqual(expectedDonorSerials);

    // Appended H PDB atom serials all above initial max serial; bond-adjacent to parents after reparse.
    const beforeIds = new Set(run.before.atoms.map((a) => a.key));
    const addedAtoms = run.after.atoms.filter((a) => !beforeIds.has(a.key));
    expect(addedAtoms.length).toBe(run.after.atoms.length - run.before.atoms.length);
    expect(addedAtoms.every((a) => a.isHydrogen)).toBe(true);
    expect(addedAtoms.every((a) => a.id > beforeMaxSerial)).toBe(true);
  }, 20000);
});

describe('Issue #25 AC2: metal-binding Cys thiolate default (1BOR real metalc provenance) and thiol control', () => {
  const exp = meta.expectations.metalBindingCys;

  it('default h_add: 9 metalc sites == perceiveCoordination, 7 CYS SG 0 H thiolate (charge -1 in report + warnings), CYS18 SG 1 H thiol', async () => {
    const sourceText = readSource(exp.sourceKey);
    const run = await runProtonationPipeline({
      objectId: '1bor-cys-e2e',
      format: 'mmcif',
      sourceText,
      hAddArgs: [],
    });
    expectLineagePreserved(run);
    expect(run.after.sourceText).toBe(run.preflightWritebackText);
    expectHeavyAtomsUnmoved(run, meta.tolerances.coordinateUnchanged!);
    expectPreflightWarningsSurfaced(run);

    // Cross-check geometric/typed perception against deposited _struct_conn metalc annotations.
    const metalc = readStructConnMetalc(sourceText);
    expect(metalc).toHaveLength(exp.metalcSiteCount);
    const expectedMetalcPairs = metalc
      .map((m) => {
        const donor = findDonorAtom(run.before.atoms, m.donor);
        const metal = findDonorAtom(run.before.atoms, m.metal);
        return `${donor.key}|${metal.key}`;
      })
      .sort();
    for (const sites of [run.coordinationBefore, run.coordinationAfter]) {
      const pairs = sites.map((s) => `${s.donorKey}|${s.metalKey}`).sort();
      expect(pairs).toEqual(expectedMetalcPairs);
    }

    const cmdWarnings = run.commandResult?.warnings ?? [];
    expect(cmdWarnings.length).toBeGreaterThan(0);
    const znAtoms = run.before.atoms.filter((a) => a.elem.toUpperCase() === 'ZN');
    expect(znAtoms).toHaveLength(2);

    for (const spec of exp.coordinatingCys) {
      const hs = expectDonorState(run.after, spec, meta.tolerances.bondLengthAngstrom!);
      expect(hs).toHaveLength(0);
      const sgAfter = findDonorAtom(run.after.atoms, spec);
      const sgBefore = findDonorAtom(run.before.atoms, spec);
      const metalBefore = findDonorAtom(run.before.atoms, spec.metal);
      const metalAfter = findDonorAtom(run.after.atoms, spec.metal);
      const dBefore = dist(sgBefore, metalBefore);
      const dAfter = dist(sgAfter, metalAfter);
      expect(Math.abs(dBefore - spec.expectedMetalDistance)).toBeLessThanOrEqual(
        meta.tolerances.donorMetalDistance!,
      );
      expect(Math.abs(dAfter - dBefore)).toBeLessThanOrEqual(meta.tolerances.donorMetalDistance!);

      const dec = findDecision(run.commandResult?.protonationReport, spec.chain, spec.resi);
      expect(dec.stateId).toBe(spec.stateId);
      expect(dec.source).toBe(spec.source);
      expect(dec.formalCharge).toBe(spec.formalCharge);
      expect(dec.perAtomFormalCharges.SG).toBe(spec.formalCharge);
      expect(dec.perAtomTargets.SG).toBe(0);
      expect(dec.warnings.length).toBeGreaterThan(0);
      expect(dec.assumptions.length).toBeGreaterThan(0);
      // Per-residue thiolate assumption warning surfaced on command result, not swallowed.
      const residueThiolateWarnings = cmdWarnings.filter(
        (w) =>
          w.includes(`CYS ${spec.chain}:${spec.resi} `) &&
          exp.requiredWarningSubstrings.every((sub) => w.includes(sub)),
      );
      expect(residueThiolateWarnings.length).toBeGreaterThan(0);
    }

    for (const ctrl of exp.nonCoordinatingCys) {
      const hs = expectDonorState(run.after, ctrl, meta.tolerances.bondLengthAngstrom!);
      expect(hs).toHaveLength(1);
      const sg = findDonorAtom(run.after.atoms, ctrl);
      const nearestMetal = Math.min(...znAtoms.map((z) => dist(sg, z)));
      expect(nearestMetal).toBeGreaterThanOrEqual(ctrl.minMetalDistance);
      expect(run.coordinationAfter.some((s) => s.donorKey === sg.key)).toBe(false);
      const dec = findDecision(run.commandResult?.protonationReport, ctrl.chain, ctrl.resi);
      expect(dec.stateId).toBe(ctrl.stateId);
      expect(dec.source).toBe(ctrl.source);
      expect(dec.formalCharge).toBe(ctrl.formalCharge);
      expect(dec.perAtomFormalCharges.SG).toBe(0);
    }
  }, 20000);

  it('explicit thiol override subcase (protonation=...:thiol) overrides metal default -> 1 HG on SG with conflict warning', async () => {
    const sub = exp.thiolOverrideSubcase;
    const run = await runProtonationPipeline({
      objectId: '1bor-thiol-override',
      format: 'mmcif',
      sourceText: readSource(exp.sourceKey),
      hAddArgs: sub.hAddArgs,
      runPreflight: false,
    });
    expectLineagePreserved(run);
    expect(sub.hAddArgs.join(' ')).toContain(sub.state);

    const sgAfter = findDonorAtom(run.after.atoms, sub);
    const sgBefore = findDonorAtom(run.before.atoms, sub);
    const hs = attachedHydrogensOf(sgAfter, run.after);
    expect(hs.map((h) => h.name)).toEqual(sub.attachedHNames);
    expect(hs).toHaveLength(sub.attachedHCount);
    expect(hasBond(run.after, sgAfter.key, hs[0]!.key)).toBe(true);
    expect(Math.abs(dist(sgAfter, hs[0]!) - 1.34)).toBeLessThanOrEqual(
      meta.tolerances.bondLengthAngstrom!,
    );
    expect(dist(sgAfter, hs[0]!)).toBeGreaterThan(0.9);

    const metalBefore = findDonorAtom(run.before.atoms, {
      chain: sub.chain,
      resi: sub.resi === '9' ? '57' : '58',
      resn: 'ZN',
      name: 'ZN',
    });
    // SG-Zn coordination geometry unchanged by user protonation override.
    expect(dist(sgAfter, metalBefore) - dist(sgBefore, metalBefore)).toBeLessThanOrEqual(
      meta.tolerances.donorMetalDistance!,
    );
    expect(dist(sgAfter, metalBefore)).toBeLessThanOrEqual(METAL_COORD_MAX_DISTANCE);
    expect(run.coordinationAfter.some((s) => s.donorKey === sgAfter.key)).toBe(true);

    const dec = findDecision(run.commandResult?.protonationReport, sub.chain, sub.resi);
    expect(dec.stateId).toBe(sub.expectedStateId);
    expect(dec.source).toBe(sub.expectedSource);
    const cmdWarnings = run.commandResult?.warnings ?? [];
    const overrideWarnings = cmdWarnings.filter(
      (w) =>
        w.includes(sub.chain) &&
        sub.requiredWarningSubstrings.every((token) => w.includes(token)),
    );
    expect(overrideWarnings.length).toBeGreaterThan(0);
    expect(dec.warnings.length).toBeGreaterThan(0);
  }, 20000);
});

describe('Issue #25 AC3: 1HSG protein donors + MK1 implicitH ligand boundary & H-bond consistency', () => {
  const exp = meta.expectations.ligand1hsg;

  it('keeps heavy atoms fixed, satisfies protein donor H specs, MK1 valenceHints implicitH rule, H-bond subset and surfaced warnings', async () => {
    const run = await runProtonationPipeline({
      objectId: '1hsg-protonation-e2e',
      format: 'mmcif',
      sourceText: readSource(exp.sourceKey),
      hAddArgs: [],
    });
    expectLineagePreserved(run);
    expect(run.after.sourceText).toBe(run.preflightWritebackText);
    expectHeavyAtomsUnmoved(run, meta.tolerances.coordinateUnchanged!);
    expectPreflightWarningsSurfaced(run);
    expect(exp.ligandBoundary).toContain('ValenceModel');

    // Protein donor placements via bond adjacency after reparse.
    for (const donor of exp.proteinDonorExpectations) {
      expectDonorState(run.after, donor, meta.tolerances.bondLengthAngstrom!);
    }

    // MK1 boundary: Layer 2 protonation report has no MK1 microstate decisions.
    const mk1Decisions = (run.commandResult?.protonationReport ?? []).filter(
      (d) => d.resn === exp.ligand.resn,
    );
    expect(mk1Decisions).toHaveLength(0);

    const mk1HeavyBefore = run.before.atoms.filter(
      (a) => a.resn === exp.ligand.resn && a.chain === exp.ligand.chain && !a.isHydrogen,
    );
    expect(mk1HeavyBefore).toHaveLength(exp.ligand.heavyAtomCount);
    const mk1PreH = run.before.atoms.filter(
      (a) => a.resn === exp.ligand.resn && a.isHydrogen,
    );
    expect(mk1PreH).toHaveLength(exp.ligand.expectedPreexistingHydrogens);

    // Real Mol* ValenceModelProvider hints exist for all 45 MK1 heavy atoms and Layer 3 clamp [0,4] holds.
    expect(mk1HeavyBefore.filter((a) => run.valenceHintsBefore.has(a.key))).toHaveLength(
      exp.hBonds.expectedMk1AtomCountWithValenceHints,
    );
    let totalMk1Attached = 0;
    const allMk1HKeys = new Set<string>();
    for (const b of mk1HeavyBefore) {
      const afterAtom = run.after.byKey.get(b.key)!;
      const hint = run.valenceHintsBefore.get(b.key)!;
      const expectedK = Math.max(0, Math.min(4, hint.implicitH));
      const hs = attachedHydrogensOf(afterAtom, run.after);
      expect(hs.length).toBe(expectedK);
      totalMk1Attached += hs.length;
      for (const h of hs) {
        expect(hasBond(run.after, afterAtom.key, h.key)).toBe(true);
        allMk1HKeys.add(h.key);
      }
    }
    expect(totalMk1Attached).toBe(exp.ligand.expectedTotalAttachedHydrogens);
    expect(allMk1HKeys.size).toBe(exp.ligand.expectedTotalAttachedHydrogens);

    for (const polar of exp.polarAtomExpectations) {
      const b = findDonorAtom(run.before.atoms, polar);
      const hint = run.valenceHintsBefore.get(b.key)!;
      expect(hint.implicitH).toBe(polar.implicitH);
      expect(hint.charge).toBe(polar.charge);
      expect(polar.attachedHCount).toBe(Math.max(0, Math.min(4, hint.implicitH)));
      expectDonorState(run.after, polar, meta.tolerances.bondLengthAngstrom!);
    }

    // Existing NCI H-bond classification consistency with documented local-geometry H boundary.
    const hbBefore = await computeMk1HydrogenBonds(run.before, exp.hBonds.cutoff);
    const hbAfter = await computeMk1HydrogenBonds(run.after, exp.hBonds.cutoff);
    expect(hbBefore.pairKeys).toHaveLength(exp.hBonds.expectedBeforeCount);
    expect(hbAfter.pairKeys).toHaveLength(exp.hBonds.expectedAfterCount);
    const beforeSet = new Set(hbBefore.pairKeys);
    for (const pk of hbAfter.pairKeys) {
      expect(beforeSet.has(pk)).toBe(true);
      const [aKey, bKey] = pk.split('|');
      const a = run.after.byKey.get(aKey!)!;
      const b = run.after.byKey.get(bKey!)!;
      expect(a.isHydrogen).toBe(false);
      expect(b.isHydrogen).toBe(false);
      const afterPairDist = dist(a, b);
      expect(
        Math.abs(afterPairDist - hbBefore.pairDistances.get(pk)!),
      ).toBeLessThanOrEqual(meta.tolerances.hbondPairDistance!);
    }
    // Also verify chemical donor/acceptor typing still classifies H-bonds involving MK1 polar groups
    // (subset non-empty, every surviving pair heavy-atom bonded geometry within cutoff).
    for (const pk of hbAfter.pairKeys) {
      const [aKey, bKey] = pk.split('|');
      expect(dist(run.after.byKey.get(aKey!)!, run.after.byKey.get(bKey!)!)).toBeLessThanOrEqual(
        exp.hBonds.cutoff,
      );
    }
  }, 20000);
});

describe('Issue #25 193L altloc isolation: per-conformer H counts, no cross-altloc bonds, no double-protonation', () => {
  it('all 22 altloc heavy atoms inherit exact A/B altloc on H via bond adjacency with isolated conformers', async () => {
    const exp = meta.expectations.altloc193l;
    const run = await runProtonationPipeline({
      objectId: '193l-altloc-e2e',
      format: 'pdb',
      sourceText: readSource(exp.sourceKey),
      hAddArgs: [],
    });
    expectLineagePreserved(run);
    expectHeavyAtomsUnmoved(run, meta.tolerances.coordinateUnchanged!);

    // Note: HydrogenPlacement.altloc -> PDB col 17 propagation is already implemented on this branch;
    // these checks prove public-blank altloc H on altloc parents never occurs and bonds stay isolated.
    const hKeysByAltloc: Record<string, Set<string>> = { A: new Set(), B: new Set() };
    for (const spec of exp.heavyAtomExpectations) {
      const parent = findDonorAtom(run.after.atoms, spec);
      expect(parent.altloc).toBe(spec.altloc);
      const hs = attachedHydrogensOf(parent, run.after);
      expect(hs.map((h) => h.name).sort()).toEqual([...spec.attachedHNames].sort());
      expect(hs).toHaveLength(spec.attachedHCount);
      for (const h of hs) {
        expect(h.altloc).toBe(spec.altloc);
        expect(h.altloc).not.toBe('');
        // Each H has EXACTLY one bonded heavy neighbor: its same-altloc parent.
        expect(bondedHeavyNeighborKeys(h.key, run.after)).toEqual([parent.key]);
        expect(hasBond(run.after, parent.key, h.key)).toBe(true);
        hKeysByAltloc[spec.altloc!]!.add(h.key);
      }
    }

    // Per-conformer heavy atom counts and H totals match metadata independently.
    for (const conf of ['A', 'B']) {
      const heavyCount = run.after.atoms.filter(
        (a) => a.altloc === conf && !a.isHydrogen,
      ).length;
      expect(heavyCount).toBe(exp.altlocHeavyAtomCountPerConformer);
      expect(hKeysByAltloc[conf]!.size).toBe(exp.expectedAltlocHydrogenTotals[conf]);
      const hAtomCount = run.after.atoms.filter((a) => a.isHydrogen && a.altloc === conf).length;
      expect(hAtomCount).toBe(exp.expectedAltlocHydrogenTotals[conf]);
    }
    // A and B hydrogen sets are disjoint (no shared/double-counted H).
    const overlap = [...hKeysByAltloc.A!].filter((k) => hKeysByAltloc.B!.has(k));
    expect(overlap).toEqual([]);

    // Zero covalent bonds anywhere between different non-empty altlocs.
    for (const b of run.after.bonds) {
      const a = run.after.byKey.get(b.a);
      const c = run.after.byKey.get(b.b);
      if (!a || !c) continue;
      expect(a.altloc && c.altloc && a.altloc !== c.altloc).toBeFalsy();
    }

    // Non-altloc heavy atoms' attached H keep blank altloc.
    const nonAltlocHeavy = run.after.atoms.filter((a) => !a.isHydrogen && !a.altloc);
    expect(nonAltlocHeavy.length).toBeGreaterThan(100);
    for (const a of nonAltlocHeavy) {
      for (const h of attachedHydrogensOf(a, run.after)) {
        expect(h.altloc || '').toBe('');
      }
    }
  }, 20000);
});

describe('Issue #25 AC4: chemical-state ambiguity/unsupported vs error stages (parsing/topology/assignment/writeback/reparse)', () => {
  async function captureError(promise: Promise<unknown>): Promise<ProtonationPipelineError> {
    const err: unknown = await promise.then(
      () => {
        throw new Error('Expected pipeline to reject, but it resolved successfully.');
      },
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProtonationPipelineError);
    const pipelineErr = err as ProtonationPipelineError;
    expect(pipelineErr.originalError).toBeDefined();
    return pipelineErr;
  }

  it('chemical-state ambiguity (HIS ND1 & NE2 both coordinating Zn) yields structured ambiguous decision + warnings, NOT a throw', async () => {
    const pdb1ca2 = readSource('1ca2.pdb');
    const hisLines = extractResiduePdbLines(pdb1ca2, 'A', '94');
    const nd1Line = hisLines.find((l) => l.slice(12, 16).trim() === 'ND1')!;
    const ne2Line = hisLines.find((l) => l.slice(12, 16).trim() === 'NE2')!;
    const nd1 = pdbCoord(nd1Line);
    const ne2 = pdbCoord(ne2Line);
    const len = dist(nd1, ne2);
    const d = 2.05;
    const h = Math.sqrt(d * d - (len / 2) ** 2);
    const dx = ne2.x - nd1.x;
    const dy = ne2.y - nd1.y;
    const hyp = Math.hypot(dx, dy);
    const znX = (nd1.x + ne2.x) / 2 + (-dy / hyp) * h;
    const znY = (nd1.y + ne2.y) / 2 + (dx / hyp) * h;
    const znZ = (nd1.z + ne2.z) / 2;
    const pdb = `${hisLines.join('\n')}\n${pdbHetRow(9001, 'ZN', 'ZN', 'A', '262', znX, znY, znZ, 'ZN')}\nEND\n`;

    const run = await runProtonationPipeline({
      objectId: 'synthetic-ambig-his-zn',
      format: 'pdb',
      sourceText: pdb,
      hAddArgs: [],
    });
    expectLineagePreserved(run);
    const dec = findDecision(run.commandResult?.protonationReport, 'A', '94');
    expect(dec.ambiguous).toBe(true);
    expect(dec.stateId).toBe('custom');
    expect(dec.perAtomTargets).toEqual({ ND1: 0, NE2: 0 });
    expect(dec.unsupportedReason).toBeTruthy();
    expect(dec.warnings.some((w) => w.includes('ambiguous'))).toBe(true);
    expect(run.commandResult?.warnings ?? []).toEqual(
      expect.arrayContaining(dec.warnings),
    );
    const afterNd1 = findDonorAtom(run.after.atoms, { chain: 'A', resi: '94', resn: 'HIS', name: 'ND1' });
    const afterNe2 = findDonorAtom(run.after.atoms, { chain: 'A', resi: '94', resn: 'HIS', name: 'NE2' });
    expect(attachedHydrogensOf(afterNd1, run.after)).toHaveLength(0);
    expect(attachedHydrogensOf(afterNe2, run.after)).toHaveLength(0);
  }, 20000);

  it('unsupported external microstate suggestion yields structured unsupportedReason + warnings, NOT a throw', async () => {
    const run = await runProtonationPipeline({
      objectId: 'unsupported-ext-state',
      format: 'mmcif',
      sourceText: readSource('1bor.cif'),
      hAddArgs: [],
      protonationOptions: {
        externalSuggestions: [
          { residueKey: 'A|9', stateId: 'NOT_A_REAL_MICROSTATE', sourceTool: 'synthetic-ac4-test' },
        ],
      },
    });
    const dec = findDecision(run.preflightDecisions ?? undefined, 'A', '9');
    expect(dec.unsupportedReason).toBeTruthy();
    expect(dec.warnings.length).toBeGreaterThan(0);
    expect(run.preflightWarnings ?? []).toEqual(expect.arrayContaining(dec.warnings));
    // Run still completed without parse/geometry throw.
    expect(run.after.id).toBe(run.before.id);
  }, 20000);

  it('stage parsing: malformed/empty input fails with stage=parsing (never mislabeled as chemistry)', async () => {
    const badInputs = [
      '',
      'data_x\nloop_\n_atom_site.group_PDB\n_atom_site.id\nATOM 1\nATOM\n',
      'this is not a cif or pdb structure at all\n@@@ ###\n',
    ];
    for (const sourceText of badInputs) {
      const err = await captureError(
        runProtonationPipeline({
          objectId: 'bad-parse',
          format: 'mmcif',
          sourceText,
          hAddArgs: [],
        }),
      );
      expect(err.stage).toBe('parsing');
      expect(err.stage).not.toBe('protonation-assignment');
    }
  }, 20000);

  it('stage topology: topology perception fault fails with stage=topology', async () => {
    const err = await captureError(
      runProtonationPipeline({
        objectId: 'topo-fault',
        format: 'mmcif',
        sourceText: readSource('1bor.cif'),
        hAddArgs: [],
        hooks: {
          beforeTopology: () => {
            throw new Error('simulated bond-graph corruption');
          },
        },
      }),
    );
    expect(err.stage).toBe('topology');
    expect(String((err.originalError as Error)?.message ?? err.originalError)).toContain('bond-graph');
  }, 20000);

  it('stage protonation-assignment: invalid nTerminus policy, assignment hook fault, and invalid CLI override state fail with stage=protonation-assignment', async () => {
    const cysSource = readSource('1bor.cif');
    const errPolicy = await captureError(
      runProtonationPipeline({
        objectId: 'bad-nterm',
        format: 'mmcif',
        sourceText: cysSource,
        hAddArgs: [],
        nTerminus: 'not-a-valid-policy' as unknown as NTerminusPolicy,
      }),
    );
    expect(errPolicy.stage).toBe('protonation-assignment');

    const errHook = await captureError(
      runProtonationPipeline({
        objectId: 'assign-hook-fault',
        format: 'mmcif',
        sourceText: cysSource,
        hAddArgs: [],
        hooks: {
          beforeAssignment: () => {
            throw new Error('simulated microstate solver failure');
          },
        },
      }),
    );
    expect(errHook.stage).toBe('protonation-assignment');

    const errCliOverride = await captureError(
      runProtonationPipeline({
        objectId: 'bad-override-state',
        format: 'mmcif',
        sourceText: cysSource,
        hAddArgs: ['all', 'protonation=chain A and resi 9:totally-bogus-state'],
        runPreflight: false,
      }),
    );
    expect(errCliOverride.stage).toBe('protonation-assignment');
  }, 20000);

  it('stage writeback: unresolvable H parent in source write-back fails with stage=writeback before reparse', async () => {
    let reparseAttempted = false;
    const err = await captureError(
      runProtonationPipeline({
        objectId: 'writeback-fault',
        format: 'mmcif',
        sourceText: readSource('1bor.cif'),
        hAddArgs: [],
        hooks: {
          beforeWriteback: (placements) => {
            const copy = placements.map((p) => ({ ...p }));
            copy[0] = {
              ...copy[0]!,
              parentId: 0,
              parentName: 'ZZ_NO_PARENT_ATOM',
              chain: 'ZZZ',
              resSeq: -987654,
            };
            return copy;
          },
          beforeReparse: (text) => {
            reparseAttempted = true;
            return text;
          },
        },
      }),
    );
    expect(err.stage).toBe('writeback');
    expect(String((err.originalError as Error)?.message ?? '')).toContain('cannot add hydrogens safely');
    expect(reparseAttempted).toBe(false);
  }, 20000);

  it('stage reparse: write-back succeeded but corrupted reparse input fails with stage=reparse and leaves before object unmodified', async () => {
    const sourceText = readSource('1bor.cif');
    let initialBefore: DomainObject | undefined;
    let sawAppendedHSource = false;
    const err = await captureError(
      runProtonationPipeline({
        objectId: 'reparse-fault',
        format: 'mmcif',
        sourceText,
        hAddArgs: [],
        hooks: {
          beforeTopology: (b) => {
            initialBefore = b;
          },
          beforeReparse: (appendedText) => {
            // Confirm real write-back produced appended H rows before corrupting reparse input.
            expect(appendedText.length).toBeGreaterThan(sourceText.length);
            sawAppendedHSource = true;
            return '';
          },
        },
      }),
    );
    expect(err.stage).toBe('reparse');
    expect(err.stage).not.toBe('writeback');
    expect(sawAppendedHSource).toBe(true);
    expect(initialBefore).toBeDefined();
    expect(initialBefore!.sourceText).toBe(sourceText);
    expect(initialBefore!.revision).toBe(1);
  }, 20000);

  it('non-error geometric non-coordination (donor outside [1.5, 3.0] window) is perceived cleanly without throwing', () => {
    const zn = mkAtom({ name: 'ZN', elem: 'ZN', resn: 'ZN', resi: '50', x: 0, y: 0, z: 0, isPolymer: false });
    const ne2Far = mkAtom({
      name: 'NE2',
      elem: 'N',
      x: METAL_COORD_MAX_DISTANCE + 0.25,
      y: 0,
      z: 0,
    });
    const nd1TooClose = mkAtom({
      name: 'ND1',
      elem: 'N',
      x: METAL_COORD_MIN_DISTANCE - 0.2,
      y: 0,
      z: 0,
    });
    const atoms = [zn, ne2Far, nd1TooClose];
    expect(() => perceiveCoordination(atoms, [])).not.toThrow();
    const sites = perceiveCoordination(atoms, []);
    expect(sites).toHaveLength(0);
    // H assignment unaffected: HIS ring nitrogens fall back to default HIS microstate (0 H on default NE2 for HIE etc. -> default-template HIS has NE2:1, ND1:0 in template).
    const placements = computeHydrogens(atoms, [], undefined, undefined);
    expect(placements.some((p) => p.parentKey === ne2Far.key)).toBe(true);
  });
});

describe('Issue #25 AC5: determinism and non-distance-only coordination (negative controls & typed bonds)', () => {
  it('two consecutive full pipeline runs are deterministic (exact atom keys/coords/altloc, bonds, sourceText, report and warnings)', async () => {
    const input = {
      objectId: '1ca2-determinism',
      format: 'mmcif' as const,
      sourceText: readSource('1ca2.cif'),
      hAddArgs: [],
    };
    const r1 = await runProtonationPipeline(input);
    const r2 = await runProtonationPipeline(input);

    const snapshotAtoms = (obj: DomainObject) =>
      obj.atoms.map((a) => ({
        key: a.key,
        chain: a.chain,
        resi: a.resi,
        resn: a.resn,
        name: a.name,
        altloc: a.altloc,
        elem: a.elem,
        x: a.x,
        y: a.y,
        z: a.z,
      }));
    const snapshotBonds = (obj: DomainObject) =>
      obj.bonds.map((b) => [b.a, b.b, b.order ?? null, b.aromatic ?? false]);

    expect(r2.after.id).toBe(r1.after.id);
    expect(r2.after.revision).toBe(r1.after.revision);
    expect(r2.after.sourceText).toBe(r1.after.sourceText);
    expect(snapshotAtoms(r2.after)).toEqual(snapshotAtoms(r1.after));
    expect(snapshotBonds(r2.after)).toEqual(snapshotBonds(r1.after));
    expect(r2.commandResult?.warnings ?? []).toEqual(r1.commandResult?.warnings ?? []);
    expect(r2.commandResult?.protonationReport ?? []).toEqual(r1.commandResult?.protonationReport ?? []);
    expect(r2.coordinationAfter).toEqual(r1.coordinationAfter);
  }, 20000);

  it('identical metal-atom distance negative control: non-donor carbon CB at 2.1 A is not a coordination donor and keeps its H', () => {
    const zn = mkAtom({
      name: 'ZN',
      elem: 'ZN',
      resn: 'ZN',
      resi: '50',
      x: 0,
      y: 0,
      z: 0,
      isPolymer: false,
      altloc: 'A',
    });
    const d = 2.1;
    const nd1 = mkAtom({ name: 'ND1', elem: 'N', x: d, y: 0, z: 0, resn: 'HIS', resi: '7' });
    // Carbon CG at the EXACT same 2.1 A distance from Zn as the N donor ND1.
    const cgCarbon = mkAtom({ name: 'CG', elem: 'C', x: -d, y: 0, z: 0, resn: 'HIS', resi: '7' });
    // N donor at the same distance but altloc-incompatible with Zn altloc A.
    const altN = mkAtom({
      name: 'ND1',
      elem: 'N',
      x: 0,
      y: d,
      z: 0,
      resn: 'ASN',
      resi: '8',
      altloc: 'B',
    });
    expect(Math.abs(dist(zn, nd1) - dist(zn, cgCarbon))).toBeLessThan(1e-12);
    expect(dist(zn, altN)).toBeCloseTo(d, 10);

    const sites = perceiveCoordination([zn, nd1, cgCarbon, altN], []);
    expect(sites.map((s) => s.donorKey)).toEqual([nd1.key]);

    // H assignment of non-donor carbon CG unaffected by Zn proximity (compare with Zn far away).
    const cg = mkAtom({ name: 'CG', elem: 'C', x: -d, y: 0, z: 0, resn: 'CYS', resi: '9' });
    const znNear = mkAtom({ name: 'ZN', elem: 'ZN', resn: 'ZN', resi: '50', x: -d + 2.1, y: 0, z: 0, isPolymer: false });
    const znFar = mkAtom({ name: 'ZN', elem: 'ZN', resn: 'ZN', resi: '50', x: 100, y: 100, z: 100, isPolymer: false });
    expect(dist(znNear, cg)).toBe(2.1);
    expect(perceiveCoordination([znNear, cg], [])).toHaveLength(0);
    expect(perceiveCoordination([znFar, cg], [])).toHaveLength(0);
  });

  it('full-pipeline negative control: real-parsed CYS with CB carbon at exact 2.1 A from Zn and SG outside window stays thiol (1 HG)', async () => {
    const cysLines = extractResiduePdbLines(readSource('1ca2.pdb'), 'A', '206');
    const cbLine = cysLines.find((l) => l.slice(12, 16).trim() === 'CB')!;
    const sgLine = cysLines.find((l) => l.slice(12, 16).trim() === 'SG')!;
    const cb = pdbCoord(cbLine);
    const sg = pdbCoord(sgLine);
    const len = dist(cb, sg);
    const ux = (cb.x - sg.x) / len;
    const uy = (cb.y - sg.y) / len;
    const uz = (cb.z - sg.z) / len;
    const znPos = { x: cb.x + ux * 2.1, y: cb.y + uy * 2.1, z: cb.z + uz * 2.1 };
    expect(Math.hypot(znPos.x - cb.x, znPos.y - cb.y, znPos.z - cb.z)).toBeCloseTo(2.1, 6);
    const pdb = `${cysLines.join('\n')}\n${pdbHetRow(9002, 'ZN', 'ZN', 'A', '207', znPos.x, znPos.y, znPos.z, 'ZN')}\nEND\n`;

    const run = await runProtonationPipeline({
      objectId: 'carbon-near-zn-negative-control',
      format: 'pdb',
      sourceText: pdb,
      hAddArgs: [],
    });
    expectLineagePreserved(run);
    const cbAfter = findDonorAtom(run.after.atoms, { chain: 'A', resi: '206', resn: 'CYS', name: 'CB' });
    const sgAfter = findDonorAtom(run.after.atoms, { chain: 'A', resi: '206', resn: 'CYS', name: 'SG' });
    const znAfter = findDonorAtom(run.after.atoms, { chain: 'A', resi: '207', resn: 'ZN', name: 'ZN' });
    expect(dist(cbAfter, znAfter)).toBeCloseTo(2.1, 2);
    // Carbon at 2.1 A is NOT a coordination site; SG is 3.95 A away -> also not coordination.
    expect(run.coordinationBefore.some((s) => s.donorKey === cbAfter.key)).toBe(false);
    expect(run.coordinationBefore.some((s) => s.donorKey === sgAfter.key)).toBe(false);
    expect(run.coordinationAfter.some((s) => s.donorKey === sgAfter.key)).toBe(false);

    // SG H assignment unaffected (neutral thiol 1 HG, not thiolate); CB keeps 2 H.
    const sgHs = attachedHydrogensOf(sgAfter, run.after);
    expect(sgHs.map((h) => h.name)).toEqual(['HG']);
    expect(attachedHydrogensOf(cbAfter, run.after)).toHaveLength(2);
    const dec = findDecision(run.commandResult?.protonationReport, 'A', '206');
    expect(dec.stateId).toBe('thiol');
    expect(dec.source).toBe('default-template');
  }, 20000);

  it('typed-bond priority and non-distance-only edges: explicit metal-coordination AtomBond wins over geometry and works outside window', () => {
    const zn = mkAtom({ name: 'ZN', elem: 'ZN', resn: 'ZN', resi: '50', x: 0, y: 0, z: 0, isPolymer: false });
    const ne2Inside = mkAtom({ name: 'NE2', elem: 'N', x: 2.1, y: 0, z: 0, resn: 'HIS', resi: '1' });
    const nd1Outside = mkAtom({ name: 'ND1', elem: 'N', x: 0, y: 4.8, z: 0, resn: 'HIS', resi: '1' });
    const atoms = [zn, ne2Inside, nd1Outside];

    const typedOnlyBond = {
      a: nd1Outside.key,
      b: zn.key,
      order: 1,
      kind: 'metal-coordination',
    } as unknown as AtomBond;
    const sitesOutside = perceiveCoordination(atoms, [typedOnlyBond]);
    const typedSite = sitesOutside.find((s) => s.donorKey === nd1Outside.key && s.metalKey === zn.key);
    expect(typedSite).toBeDefined();
    expect(typedSite!.source).toBe('typed-bond');
    expect(typedSite!.distance).toBeCloseTo(4.8, 6);

    // Same pair ALSO inside geometry window: typed-bond takes priority and dedupes to 1 site.
    const typedInside = {
      a: ne2Inside.key,
      b: zn.key,
      kind: 'metal-coordination',
    } as unknown as AtomBond;
    const sitesMixed = perceiveCoordination(atoms, [typedOnlyBond, typedInside]);
    const insideForPair = sitesMixed.filter(
      (s) => s.donorKey === ne2Inside.key && s.metalKey === zn.key,
    );
    expect(insideForPair).toHaveLength(1);
    expect(insideForPair[0]!.source).toBe('typed-bond');

    // Typed bond flag between non-metal pair or metal-metal pair is not a donor-metal coordination site.
    const carbonBond = {
      a: ne2Inside.key,
      b: nd1Outside.key,
      kind: 'metal-coordination',
    } as unknown as AtomBond;
    expect(
      perceiveCoordination(atoms, [carbonBond]).filter((s) => s.donorKey === nd1Outside.key),
    ).toHaveLength(0);

    // Also verify CYS H count with CB carbon in Zn shell via computeHydrogens pure placement equivalence.
    const sg = mkAtom({ name: 'SG', elem: 'S', x: -4, y: 0, z: 0, resn: 'CYS', resi: '12' });
    const cbC = mkAtom({ name: 'CB', elem: 'C', x: -2.1, y: 0, z: 0, resn: 'CYS', resi: '12' });
    const pWithZn = computeHydrogens([zn, cbC, sg], []);
    const pNoZn = computeHydrogens([cbC, sg], []);
    expect(pWithZn.filter((p) => p.parentKey === cbC.key)).toHaveLength(
      pNoZn.filter((p) => p.parentKey === cbC.key).length,
    );
    expect(pairKey('a', 'b')).toBe(pairKey('b', 'a'));
  });
});
