import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bond, Structure, StructureElement, StructureProperties, Unit } from 'molstar/lib/mol-model/structure.js';
import { BondType, SecondaryStructureType } from 'molstar/lib/mol-model/structure/model/types.js';
import { ModelSecondaryStructure } from 'molstar/lib/mol-model-formats/structure/property/secondary-structure.js';
import { SecondaryStructureProvider } from 'molstar/lib/mol-model-props/computed/secondary-structure.js';
import {
  extractStructureData,
  loadHeadlessStructure,
} from '@/engine/molstarCore';
import {
  SOLVENT_RESN,
  finalizeAtoms,
  makeAtomKey,
  normalizeResi,
  residueKeyOf,
  type AtomBond,
  type AtomRecord,
  type RawAtom,
  type RawBond,
} from '@/domain/atoms';
import { inferCovalentBondPairs } from '@/domain/bonds';
import { buildSpatialGrid } from '@/domain/spatialGrid';
import { createSelectionEvalContext, evaluateSelectionText } from '@/selection/evaluate';
import { createDomainObject, emptyDomain } from '@/domain/state';

// ---------------------------------------------------------------------------
// Golden equivalence of the optimized structure extraction / atom finalization
// / bond inference against reference implementations using Mol* StructureProperties
// and a brute-force O(N^2) covalent distance pass. Uses committed repo fixtures
// so CI never depends on local cache paths.
// ---------------------------------------------------------------------------

const FIXTURES: Array<{ path: string; format: 'pdb' | 'mmcif' }> = [
  { path: 'tests/fixtures/scientific/193l.pdb', format: 'pdb' },
  { path: 'tests/e2e/fixtures/1hsg.pdb', format: 'pdb' },
  { path: 'tests/fixtures/scientific/1bor.cif', format: 'mmcif' },
  { path: 'tests/fixtures/scientific/1ca2.cif', format: 'mmcif' },
  { path: 'tests/fixtures/covalent/covpl.cif', format: 'mmcif' },
  { path: 'tests/fixtures/selection/alt_ins.pdb', format: 'pdb' },
  { path: 'tests/fixtures/selection/4hhb.pdb', format: 'pdb' },
  { path: 'tests/fixtures/selection/1ubq.pdb', format: 'pdb' },
  { path: 'tests/fixtures/selection/1bna.cif', format: 'mmcif' },
  { path: 'tests/fixtures/selection/1ehz.cif', format: 'mmcif' },
];

const HELIX_MASK =
  SecondaryStructureType.SecondaryStructureDssp.H |
  SecondaryStructureType.SecondaryStructureDssp.G |
  SecondaryStructureType.SecondaryStructureDssp.I |
  SecondaryStructureType.SecondaryStructureMmcif.helx_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_al_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_3t_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_pi_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_27_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_ga_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_om_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_pp_p |
  SecondaryStructureType.SecondaryStructureMmcif.helx_rh_ot_p;
const BETA_MASK =
  SecondaryStructureType.SecondaryStructureDssp.E |
  SecondaryStructureType.SecondaryStructureDssp.B |
  SecondaryStructureType.SecondaryStructureMmcif.strn;

function referenceClassifySs(flag: number): string {
  if ((flag & HELIX_MASK) !== 0) return 'H';
  if ((flag & BETA_MASK) !== 0) return 'S';
  return '';
}

function referenceExtract(structure: Structure, format?: 'pdb' | 'mmcif') {
  const raw: RawAtom[] = [];
  const unitRanges: Array<{ unit: Unit; start: number; length: number }> = [];
  const rangeByUnit = new Map<Unit, { start: number; unit: Unit.Atomic }>();
  const computedSsMap = SecondaryStructureProvider.get(structure).value;
  const normalizeCode = (value: unknown): string => {
    const s = String(value ?? '');
    return s && s !== '.' && s !== '?' ? s : '';
  };
  for (const unit of structure.units) {
    if (!Unit.isAtomic(unit)) continue;
    const atomicUnit = unit as Unit.Atomic;
    const start = raw.length;
    rangeByUnit.set(unit, { start, unit: atomicUnit });
    const elements = unit.elements;
    unitRanges.push({ unit, start, length: elements.length });
    const ss = computedSsMap?.get(unit.invariantId) ?? ModelSecondaryStructure.Provider.get(unit.model);
    for (let i = 0; i < elements.length; i++) {
      const element = elements[i]!;
      const loc = StructureElement.Location.create(structure, unit, element);
      const chain = String(StructureProperties.chain.auth_asym_id(loc) ?? '');
      const segi = normalizeCode(StructureProperties.chain.label_asym_id(loc));
      const resSeqRaw = Number(StructureProperties.residue.auth_seq_id(loc));
      const resSeq = Number.isFinite(resSeqRaw) ? resSeqRaw : 0;
      const insCode = normalizeCode(StructureProperties.residue.pdbx_PDB_ins_code(loc));
      const resn = String(StructureProperties.atom.label_comp_id(loc) ?? '');
      const name = String(
        StructureProperties.atom.auth_atom_id(loc) || StructureProperties.atom.label_atom_id(loc) || '',
      );
      const altloc = normalizeCode(StructureProperties.atom.label_alt_id(loc));
      const elem = String(StructureProperties.atom.type_symbol(loc) ?? '');
      const x = Number(StructureProperties.atom.x(loc));
      const y = Number(StructureProperties.atom.y(loc));
      const z = Number(StructureProperties.atom.z(loc));
      const bRaw = Number(StructureProperties.atom.B_iso_or_equiv(loc));
      const idRaw = Number(StructureProperties.atom.id(loc));
      const occRaw = Number(StructureProperties.atom.occupancy(loc));
      const rI = unit.residueIndex[element]!;
      const ssFlag = Number(ss ? ss.type[ss.getIndex(rI)] : 0);
      const entityType = StructureProperties.entity.type(loc);
      let labelSeqId: number | undefined;
      if (format === 'mmcif' && entityType === 'polymer') {
        const v = Number(StructureProperties.residue.label_seq_id(loc));
        if (Number.isFinite(v) && v >= 1) labelSeqId = Math.trunc(v);
      }
      const mtRaw = unit.model.atomicHierarchy.derived.residue.moleculeType[rI];
      const moleculeType = typeof mtRaw === 'number' && Number.isFinite(mtRaw) ? mtRaw : undefined;
      const compTypeRaw = unit.model.properties.chemicalComponentMap.get(resn)?.type;
      const chemCompType = compTypeRaw ? String(compTypeRaw).trim().toLowerCase() : undefined;
      raw.push({
        id: Number.isFinite(idRaw) ? idRaw : raw.length + 1,
        chain,
        resSeq,
        insCode,
        resn,
        name,
        altloc,
        elem,
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        z: Number.isFinite(z) ? z : 0,
        isPolymer: entityType === 'polymer',
        isSolvent: entityType === 'water',
        bfactor: Number.isFinite(bRaw) ? bRaw : 0,
        occupancy: Number.isFinite(occRaw) ? occRaw : 1,
        segi,
        labelAsymId: segi,
        ...(moleculeType !== undefined ? { moleculeType } : {}),
        ...(chemCompType ? { chemCompType } : {}),
        ss: referenceClassifySs(ssFlag),
        ...(labelSeqId !== undefined ? { labelSeqId } : {}),
      });
    }
  }

  const bonds: RawBond[] = [];
  const seen = new Map<string, number>();
  for (const { start, unit } of rangeByUnit.values()) {
    const iter = new Bond.ElementBondIterator();
    const elements = unit.elements;
    for (let i = 0; i < elements.length; i++) {
      iter.setElement(structure, unit, i as StructureElement.UnitIndex);
      while (iter.hasNext) {
        const bond = iter.move();
        const otherRange = rangeByUnit.get(bond.otherUnit);
        if (!otherRange) continue;
        const a = start + i;
        const b = otherRange.start + bond.otherIndex;
        if (a === b) continue;
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        const key = `${lo}:${hi}`;
        const order = typeof bond.order === 'number' && bond.order > 0 ? bond.order : undefined;
        const aromatic = BondType.is(bond.type, BondType.fromName('aromatic'));
        const isCoordination = BondType.is(bond.type, BondType.fromName('metal-coordination'));
        const existingIdx = seen.get(key);
        if (existingIdx !== undefined) {
          const prev = bonds[existingIdx]!;
          if (!prev.aromatic && aromatic) prev.aromatic = true;
          if ((!prev.order || prev.order < (order ?? 0)) && order) prev.order = order;
          if (isCoordination) prev.kind = 'metal-coordination';
          continue;
        }
        seen.set(key, bonds.length);
        bonds.push({
          a: lo,
          b: hi,
          ...(order ? { order } : {}),
          ...(aromatic ? { aromatic: true } : {}),
          ...(isCoordination ? { kind: 'metal-coordination' as const } : {}),
        });
      }
    }
  }
  return { rawAtoms: raw, bonds, unitRanges };
}

const RADII: Record<string, number> = {
  H: 0.31, D: 0.31, B: 0.84, C: 0.76, N: 0.71, O: 0.66, F: 0.57,
  SI: 1.11, P: 1.07, S: 1.05, CL: 1.02, BR: 1.2, I: 1.39, SE: 1.2,
};

function referenceInferBonds(atoms: RawAtom[]): Array<{ a: number; b: number }> {
  const pairs: Array<{ a: number; b: number }> = [];
  const indexed: number[] = [];
  for (let i = 0; i < atoms.length; i++) {
    const r = RADII[atoms[i]!.elem.trim().toUpperCase()] ?? 0;
    if (r) indexed.push(i);
  }
  for (let ii = 0; ii < indexed.length; ii++) {
    const i = indexed[ii]!;
    const a = atoms[i]!;
    const ra = RADII[a.elem.trim().toUpperCase()]!;
    for (let jj = ii + 1; jj < indexed.length; jj++) {
      const j = indexed[jj]!;
      const b = atoms[j]!;
      const rb = RADII[b.elem.trim().toUpperCase()]!;
      if (a.altloc && b.altloc && a.altloc !== b.altloc) continue;
      if (a.chain === b.chain && a.resSeq === b.resSeq && a.insCode === b.insCode && a.name === b.name) {
        continue;
      }
      const dx = a.x - b.x;
      const dy = a.y - b.y;
      const dz = a.z - b.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      const maxD = ra + rb + 0.52;
      if (distSq >= 0.4 * 0.4 && distSq < maxD * maxD) pairs.push({ a: i, b: j });
    }
  }
  return pairs;
}

function referenceGridInferBonds(atoms: RawAtom[]): Array<{ a: number; b: number }> {
  const indexed: Array<{ origIdx: number; radius: number; atom: RawAtom }> = [];
  for (let i = 0; i < atoms.length; i++) {
    const radius = RADII[atoms[i]!.elem.trim().toUpperCase()] ?? 0;
    if (radius) indexed.push({ origIdx: i, radius, atom: atoms[i]! });
  }
  if (indexed.length < 2) return [];
  const grid = buildSpatialGrid(indexed.map((e) => e.atom), 3.4);
  const pairs: Array<{ a: number; b: number }> = [];
  for (let i = 0; i < indexed.length; i++) {
    const aEntry = indexed[i]!;
    const a = aEntry.atom;
    const res = grid.find(a.x, a.y, a.z, aEntry.radius + 1.4 + 0.52);
    for (let k = 0; k < res.count; k++) {
      const j = res.indices[k]!;
      if (j <= i) continue;
      const bEntry = indexed[j]!;
      const b = bEntry.atom;
      if (a.altloc && b.altloc && a.altloc !== b.altloc) continue;
      if (a.chain === b.chain && a.resSeq === b.resSeq && a.insCode === b.insCode && a.name === b.name) {
        continue;
      }
      const maxD = aEntry.radius + bEntry.radius + 0.52;
      if (res.squaredDistances[k]! >= 0.4 * 0.4 && res.squaredDistances[k]! < maxD * maxD) {
        pairs.push({ a: aEntry.origIdx, b: bEntry.origIdx });
      }
    }
  }
  return pairs;
}

function sortPairs(pairs: Array<{ a: number; b: number }>): Array<{ a: number; b: number }> {
  return [...pairs].sort((x, y) => x.a - y.a || x.b - y.b);
}

function referenceFinalizeAtoms(objectId: string, raw: RawAtom[], rawBonds: ReadonlyArray<RawBond> = []) {
  const residueHasCarbon = new Map<string, boolean>();
  for (const a of raw) {
    const rk = residueKeyOf(a.chain, normalizeResi(a.resSeq, a.insCode));
    if (a.elem.toUpperCase() === 'C') residueHasCarbon.set(rk, true);
    else if (!residueHasCarbon.has(rk)) residueHasCarbon.set(rk, false);
  }
  const seen = new Map<string, number>();
  const atoms: AtomRecord[] = [];
  const byKey = new Map<string, AtomRecord>();
  const finalKeyByRawIndex: string[] = new Array(raw.length);
  const chains: string[] = [];
  const chainSet = new Set<string>();
  const residueSet = new Set<string>();
  const normalizeSs = (value: unknown) => {
    const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (code === 'H') return 'H' as const;
    if (code === 'S' || code === 'E' || code === 'B') return 'S' as const;
    if (code === 'L' || code === 'C') return 'L' as const;
    return '';
  };

  for (const a of raw) {
    const resi = normalizeResi(a.resSeq, a.insCode);
    const resn = a.resn.trim().toUpperCase();
    const name = a.name.trim();
    const altloc = a.altloc && a.altloc !== '.' && a.altloc !== '?' ? a.altloc.trim() : '';
    const chain = a.chain.trim();
    const elem = a.elem.trim().toUpperCase();
    const isPolymer = a.isPolymer;
    const isSolvent = a.isSolvent || SOLVENT_RESN.has(resn);
    const rk = residueKeyOf(chain, resi);
    const isOrganic = !isPolymer && !isSolvent && !!residueHasCarbon.get(rk);
    let key = makeAtomKey({ chain, resi, resn, name, altloc });
    const count = seen.get(key) ?? 0;
    if (count > 0) key = `${key}#${count + 1}`;
    seen.set(key, count + 1);
    finalKeyByRawIndex[atoms.length] = key;
    const atom: AtomRecord = {
      key, objectId,
      id: Number.isFinite(a.id) ? Number(a.id) : 0,
      chain, resi, resSeq: a.resSeq,
      insCode: a.insCode === '.' || a.insCode === '?' ? '' : a.insCode,
      resn, name, altloc, elem, x: a.x, y: a.y, z: a.z,
      isPolymer, isSolvent, isOrganic,
      isHydrogen: elem === 'H' || elem === 'D',
      residueKey: rk,
      bfactor: a.bfactor ?? 0,
      occupancy: Number.isFinite(a.occupancy) ? Number(a.occupancy) : 1,
      segi: a.segi ?? '',
      ...(a.moleculeType !== undefined ? { moleculeType: a.moleculeType } : {}),
      ...(a.chemCompType !== undefined ? { chemCompType: a.chemCompType } : {}),
      ss: normalizeSs(a.ss),
    } as AtomRecord;
    if (a.labelAsymId) atom.labelAsymId = a.labelAsymId;
    if (a.labelSeqId !== undefined) atom.labelSeqId = a.labelSeqId;
    atoms.push(atom);
    byKey.set(key, atom);
    if (!chainSet.has(chain)) {
      chainSet.add(chain);
      chains.push(chain);
    }
    residueSet.add(rk);
  }
  const bonds: AtomBond[] = [];
  const bondSeen = new Map<string, number>();
  const allRawBonds: RawBond[] = [...rawBonds, ...referenceInferBonds(raw)];
  for (const b of allRawBonds) {
    const ka = finalKeyByRawIndex[b.a];
    const kb = finalKeyByRawIndex[b.b];
    if (!ka || !kb || ka === kb) continue;
    const a = ka < kb ? ka : kb;
    const z = ka < kb ? kb : ka;
    const id = `${a}\u0000${z}`;
    const existingIdx = bondSeen.get(id);
    if (existingIdx !== undefined) {
      const prev = bonds[existingIdx]!;
      if (b.kind === 'metal-coordination' && prev.kind !== 'metal-coordination') prev.kind = 'metal-coordination';
      else if (b.kind && !prev.kind) prev.kind = b.kind;
      continue;
    }
    bondSeen.set(id, bonds.length);
    bonds.push({
      a,
      b: z,
      ...(typeof b.order === 'number' && b.order > 0 ? { order: b.order } : {}),
      ...(b.aromatic ? { aromatic: true } : {}),
      ...(b.kind ? { kind: b.kind } : {}),
    });
  }
  bonds.sort((x, y) => (x.a < y.a ? -1 : x.a > y.a ? 1 : x.b < y.b ? -1 : x.b > y.b ? 1 : 0));
  return { atoms, byKey, chains, residueCount: residueSet.size, bonds };
}

describe('structure extraction & finalization golden equivalence', () => {
  for (const fixture of FIXTURES) {
    it(`matches reference extract/finalize on ${fixture.path}`, async () => {
      const text = readFileSync(resolve(process.cwd(), fixture.path), 'utf8');
      const loaded = await loadHeadlessStructure('obj', fixture.format, text);
      const ref = referenceExtract(loaded.structure, fixture.format);
      const got = extractStructureData(loaded.structure, fixture.format);

      expect(got.rawAtoms).toEqual(ref.rawAtoms);
      expect(got.bonds).toEqual(ref.bonds);
      expect(got.unitRanges.map((r) => ({ start: r.start, length: r.length, unitId: r.unit.id }))).toEqual(
        ref.unitRanges.map((r) => ({ start: r.start, length: r.length, unitId: r.unit.id })),
      );

      const refTable = referenceFinalizeAtoms('obj', ref.rawAtoms, ref.bonds);
      const gotTable = finalizeAtoms('obj', got.rawAtoms, got.bonds);
      expect(gotTable.atoms).toEqual(refTable.atoms);
      expect(gotTable.bonds).toEqual(refTable.bonds);
      expect(gotTable.chains).toEqual(refTable.chains);
      expect(gotTable.residueCount).toBe(refTable.residueCount);
      expect(gotTable.byKey.size).toBe(gotTable.atoms.length);
      expect(refTable.byKey.size).toBe(refTable.atoms.length);
      expect(gotTable.byKey.size).toBe(refTable.byKey.size);

      // Bond geometry inference: exact order match with baseline grid pass, and
      // identical pair set to brute-force O(N^2) distance checks.
      expect(inferCovalentBondPairs(ref.rawAtoms)).toEqual(referenceGridInferBonds(ref.rawAtoms));
      expect(sortPairs(inferCovalentBondPairs(ref.rawAtoms))).toEqual(sortPairs(referenceInferBonds(ref.rawAtoms)));
    }, 20000);
  }

  it('normalizes varied secondary-structure strings identically to baseline', () => {
    const codes: unknown[] = ['H', 'S', 'L', '', 'h', 'e', 'B', 'C', ' s ', 'c', 'X', null, undefined, 1];
    const raw: RawAtom[] = codes.map((ss, i) => ({
      id: i + 1, chain: 'A', resSeq: i + 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '',
      elem: 'C', x: i * 10, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: ss as RawAtom['ss'],
    }));
    expect(finalizeAtoms('o', raw, []).atoms.map((a) => a.ss)).toEqual(
      referenceFinalizeAtoms('o', raw, []).atoms.map((a) => a.ss),
    );
  });
});

describe('duplicate atom identity disambiguation', () => {
  function dupRaw(n: number): RawAtom[] {
    const out: RawAtom[] = [];
    for (let i = 0; i < n; i++) {
      out.push({
        id: i + 1, chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: '',
        elem: 'C', x: i * 1.5, y: 0, z: 0, isPolymer: true, isSolvent: false, ss: 'L',
      });
    }
    return out;
  }

  it('keeps 3+ duplicate atoms uniquely keyed and fully represented in byKey and bonds', () => {
    const raw = dupRaw(5);
    const rawBonds: RawBond[] = [
      { a: 0, b: 1, order: 1 },
      { a: 1, b: 2, order: 1 },
      { a: 2, b: 3, order: 1 },
      { a: 0, b: 4, kind: 'metal-coordination' },
    ];
    const table = finalizeAtoms('dup', raw, rawBonds);
    expect(table.atoms.map((a) => a.key)).toEqual([
      'A:1:ALA:CA',
      'A:1:ALA:CA#2',
      'A:1:ALA:CA#3',
      'A:1:ALA:CA#4',
      'A:1:ALA:CA#5',
    ]);
    expect(table.byKey.size).toBe(table.atoms.length);
    for (const a of table.atoms) expect(table.byKey.get(a.key)).toBe(a);
    for (const b of table.bonds) {
      expect(b.a).not.toBe(b.b);
      expect(table.byKey.has(b.a)).toBe(true);
      expect(table.byKey.has(b.b)).toBe(true);
    }
    expect(table.bonds.some((b) => b.kind === 'metal-coordination')).toBe(true);
  });

  it('avoids collision with literal base keys that already end in #N', () => {
    const base = dupRaw(1)[0]!;
    // `name: 'CA#2'` has literal base key `A:1:ALA:CA#2`, which collides with the
    // `#2` duplicate suffix of `A:1:ALA:CA`.
    const withLiteral: RawAtom[] = [
      { ...base, name: 'CA#2' },
      { ...base, name: 'CA' },
      { ...base, name: 'CA' },
      { ...base, name: 'CA' },
    ];
    const table = finalizeAtoms('lit', withLiteral, []);
    expect(table.atoms.map((a) => a.key)).toEqual([
      'A:1:ALA:CA#2',
      'A:1:ALA:CA',
      'A:1:ALA:CA#3',
      'A:1:ALA:CA#4',
    ]);
    expect(new Set(table.atoms.map((a) => a.key)).size).toBe(withLiteral.length);
    expect(table.byKey.size).toBe(withLiteral.length);
  });
});

describe('covalent bond inference and within selection on compact grids', () => {
  it('excludes metals, conflicting altlocs and same-atom altlocs identically to O(N^2)', () => {
    const atoms: RawAtom[] = [
      { id: 1, chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: 'A', elem: 'C', x: 0, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { id: 2, chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CA', altloc: 'B', elem: 'C', x: 1.5, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { id: 3, chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'CB', altloc: 'B', elem: 'C', x: 0.8, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { id: 4, chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'ZN', altloc: '', elem: 'ZN', x: 2.0, y: 0, z: 0, isPolymer: false, isSolvent: false },
      { id: 5, chain: 'A', resSeq: 1, insCode: '', resn: 'ALA', name: 'D1', altloc: '', elem: 'D', x: 0, y: 0.9, z: 0, isPolymer: true, isSolvent: false },
      // Boundary distances around min (0.4 Å) and C-C max (2.04 Å).
      { id: 6, chain: 'A', resSeq: 2, insCode: 'A', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 0.39, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { id: 7, chain: 'A', resSeq: 3, insCode: '?', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 2.03, y: 0, z: 0, isPolymer: true, isSolvent: false },
      { id: 8, chain: 'A', resSeq: 4, insCode: '', resn: 'ALA', name: 'CA', altloc: '', elem: 'C', x: 2.05, y: 0, z: 0, isPolymer: true, isSolvent: false },
    ];
    expect(inferCovalentBondPairs(atoms)).toEqual(referenceGridInferBonds(atoms));
    expect(sortPairs(inferCovalentBondPairs(atoms))).toEqual(sortPairs(referenceInferBonds(atoms)));
  });

  it('selection within matches brute-force Euclidean distance filtering', async () => {
    const text = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
    const loaded = await loadHeadlessStructure('u', 'pdb', text);
    const { object } = createDomainObject({
      id: 'u',
      name: 'u',
      format: 'pdb',
      sourceText: text,
      info: {
        table: loaded.table,
        bonds: loaded.table.bonds,
        warnings: [],
        hasLigand: loaded.table.atoms.some((a) => a.isOrganic),
        hasPlddt: false,
      },
    });
    const domain = { ...emptyDomain(), objects: [object] };
    const ctx = createSelectionEvalContext(domain);
    const anchor = object.atoms[Math.floor(object.atoms.length / 2)]!;
    const expr = `all within 4.5 of (name CA and chain ${anchor.chain} and resi ${anchor.resi})`;
    const got = evaluateSelectionText(expr, ctx).get('u') ?? new Set<string>();

    const ref = new Set<string>();
    for (const a of object.atoms) {
      for (const b of object.atoms) {
        if (b.chain === anchor.chain && b.resi === anchor.resi && b.name === 'CA') {
          const d = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
          if (d <= 4.5 + 1e-9) ref.add(a.key);
        }
      }
    }
    expect([...got].sort()).toEqual([...ref].sort());
    expect(got.size).toBeGreaterThan(0);
  });
});
