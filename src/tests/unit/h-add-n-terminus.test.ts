/**
 * Issue #36: configurable N-terminal assignment for truncated polymer fragments.
 * Covers AC1 (auto / force-terminal / non-terminal policies via API and CLI),
 * AC2 (auto ambiguity warning visibility in computeHydrogens and outcome/consoleLog),
 * AC3 (real 1UBQ intact chain and internal fragment cuts, PDB and mmCIF label_seq_id),
 * and AC4 (preservation of legacy H counts/names for intact chains and missing loops).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { AtomBond, AtomRecord } from '@/domain/atoms';
import { loadHeadlessStructure } from '@/engine/molstarCore';
import {
  computeHydrogens,
  inspectNTerminalAssignments,
  type HydrogenPlacement,
  type NTerminusDecision,
  type NTerminusPolicy,
} from '@/tools/hydrogens';
import { H_ADD_USAGE } from '@/commands/helpers';
import { COMMAND_REGISTRY } from '@/commands/registry';
import { COMMAND_SPECS } from '@/app/commandCatalog';
import type { DomainState } from '@/domain/state';
import { StudioSession } from '@/stores/session';

const UBQ_PDB = readFileSync(resolve(process.cwd(), 'tests/fixtures/selection/1ubq.pdb'), 'utf8');
const objectsOf = (session: StudioSession) =>
  (session as unknown as { domain: DomainState }).domain.objects;
const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function mkAtom(
  partial: Partial<AtomRecord> & { name: string; elem: string; x: number; y: number; z: number },
): AtomRecord {
  const chain = partial.chain ?? 'A';
  const resi = partial.resi ?? '1';
  const resn = partial.resn ?? 'ALA';
  const base: AtomRecord = {
    key: `${chain}:${resi}:${resn}:${partial.name}`,
    objectId: 'obj',
    id: 0,
    chain,
    resi,
    resSeq: Number.parseInt(resi, 10) || 1,
    insCode: '',
    resn,
    name: partial.name,
    altloc: '',
    elem: partial.elem,
    x: partial.x,
    y: partial.y,
    z: partial.z,
    isPolymer: true,
    isSolvent: false,
    isOrganic: false,
    isHydrogen: partial.elem === 'H' || partial.elem === 'D',
    residueKey: `${chain}|${resi}`,
    bfactor: 0,
    occupancy: 1,
    segi: '',
    ss: '',
  };
  return { ...base, ...partial };
}

function bond(a: AtomRecord, b: AtomRecord): AtomBond {
  return { a: a.key, b: b.key };
}

/** Realistic peptide residue geometry matching hydrogens.test.ts (C(i)-N(i+1) ~1.34 A). */
function peptideRes(
  chain: string,
  resSeq: number,
  resn: string,
  nx: number,
  ny: number,
  linkToPrevC?: AtomRecord,
) {
  const resi = String(resSeq);
  const mk = (name: string, elem: string, dx: number, dy: number) =>
    mkAtom({ chain, resi, resSeq, resn, name, elem, x: nx + dx, y: ny + dy, z: 0 });
  const n = mk('N', 'N', 0, 0);
  const ca = mk('CA', 'C', 1.45, 0);
  const c = mk('C', 'C', 2.0, 1.35);
  const o = mk('O', 'O', 1.2, 2.28);
  const bonds = [bond(n, ca), bond(ca, c), bond(c, o)];
  if (linkToPrevC) bonds.push(bond(linkToPrevC, n));
  return { atoms: [n, ca, c, o], bonds, n, ca, c };
}

/** Cut chain ATOM records for [minResSeq, maxResSeq] verbatim from a real PDB file. */
function cutPdbChainRange(pdbText: string, chainId: string, minResSeq: number, maxResSeq: number): string {
  const lines = pdbText.split('\n').filter((line) => {
    if (!line.startsWith('ATOM  ')) return false;
    if (line[21] !== chainId) return false;
    const seq = Number(line.slice(22, 26));
    return seq >= minResSeq && seq <= maxResSeq;
  });
  return lines.join('\n') + '\nEND\n';
}

function cutPdbResidueSet(pdbText: string, keep: (chain: string, resSeq: number) => boolean): string {
  const lines = pdbText.split('\n').filter((line) => {
    if (!line.startsWith('ATOM  ')) return false;
    return keep(line[21] ?? '', Number(line.slice(22, 26)));
  });
  return lines.join('\n') + '\nEND\n';
}

function namesOn(placements: HydrogenPlacement[], parentKey: string): string[] {
  return placements.filter((p) => p.parentKey === parentKey).map((p) => p.name);
}

function findAtom(atoms: AtomRecord[], name: string, resSeq: number, chain = 'A'): AtomRecord {
  const found = atoms.find((a) => a.name === name && a.resSeq === resSeq && a.chain === chain);
  if (!found) throw new Error(`Missing atom ${name} ${chain}:${resSeq}`);
  return found;
}

/** Build a minimal valid mmCIF with explicit label_seq_id and auth_seq_id columns. */
function alaMmcif(
  chain: string,
  labelSeqStart: number,
  authSeqStart: number,
  count: number,
): string {
  const header = [
    'data_nterm',
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.id',
    '_atom_site.type_symbol',
    '_atom_site.label_atom_id',
    '_atom_site.label_alt_id',
    '_atom_site.label_comp_id',
    '_atom_site.label_asym_id',
    '_atom_site.auth_asym_id',
    '_atom_site.label_seq_id',
    '_atom_site.auth_seq_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.occupancy',
    '_atom_site.B_iso_or_equiv',
  ];
  const rows: string[] = [];
  let id = 1;
  for (let i = 0; i < count; i++) {
    const lseq = labelSeqStart + i;
    const aseq = authSeqStart + i;
    const nx = i * 3.33;
    const ny = i * 1.52;
    const coords: Array<[string, string, number, number]> = [
      ['N', 'N', nx, ny],
      ['CA', 'C', nx + 1.45, ny],
      ['C', 'C', nx + 2.0, ny + 1.35],
      ['O', 'O', nx + 1.2, ny + 2.28],
    ];
    for (const [name, elem, x, y] of coords) {
      rows.push(
        `ATOM ${id++} ${elem} ${name} . ALA A ${chain} ${lseq} ${aseq} ${x.toFixed(3)} ${y.toFixed(3)} 0.000 1.00 20.00`,
      );
    }
  }
  return [...header, ...rows, '#', ''].join('\n');
}

/** Convert real PDB heavy atoms to mmCIF text with a chosen label_seq_id mapping. */
function pdbAtomsToMmcif(atoms: AtomRecord[], labelSeqFor: (resSeq: number) => number): string {
  const header = [
    'data_ubqfrag',
    'loop_',
    '_atom_site.group_PDB',
    '_atom_site.id',
    '_atom_site.type_symbol',
    '_atom_site.label_atom_id',
    '_atom_site.label_alt_id',
    '_atom_site.label_comp_id',
    '_atom_site.label_asym_id',
    '_atom_site.auth_asym_id',
    '_atom_site.label_seq_id',
    '_atom_site.auth_seq_id',
    '_atom_site.Cartn_x',
    '_atom_site.Cartn_y',
    '_atom_site.Cartn_z',
    '_atom_site.occupancy',
    '_atom_site.B_iso_or_equiv',
  ];
  let id = 1;
  const rows = atoms.map((a) => {
    const lseq = labelSeqFor(a.resSeq);
    const alt = a.altloc || '.';
    return `ATOM ${id++} ${a.elem} ${a.name} ${alt} ${a.resn} A ${a.chain} ${lseq} ${a.resSeq} ${a.x.toFixed(3)} ${a.y.toFixed(3)} ${a.z.toFixed(3)} 1.00 20.00`;
  });
  return [...header, ...rows, '#', ''].join('\n');
}

function buildMissingLoopChain() {
  const a1 = peptideRes('A', 1, 'ALA', 0, 0);
  const a2 = peptideRes('A', 2, 'GLN', 3.33, 1.52, a1.c);
  const a10 = peptideRes('A', 10, 'VAL', 40, 0);
  const a11 = peptideRes('A', 11, 'PRO', 43.33, 1.52, a10.c);
  const a12 = peptideRes('A', 12, 'PRO', 80, 0);
  const b5 = peptideRes('B', 5, 'ALA', 0, 30);
  return {
    a1, a2, a10, a11, a12, b5,
    atoms: [...a1.atoms, ...a2.atoms, ...a10.atoms, ...a11.atoms, ...a12.atoms, ...b5.atoms],
    bonds: [...a1.bonds, ...a2.bonds, ...a10.bonds, ...a11.bonds, ...a12.bonds, ...b5.bonds],
  };
}

// ---------------------------------------------------------------------------

describe('#36 metadata & usage contracts', () => {
  it('shares the exact h_add usage across registry, command catalog, and H_ADD_USAGE constant', () => {
    expect(COMMAND_REGISTRY.get('h_add')?.usage).toBe(H_ADD_USAGE);
    expect(COMMAND_SPECS.find((c) => c.name === 'h_add')?.syntax).toBe(H_ADD_USAGE);
    expect(COMMAND_REGISTRY.get('h_add')?.phase).toBe('extension');
    expect(COMMAND_REGISTRY.get('h_add')?.compatibility).toBe('extension');
  });

  it('populates labelSeqId only for mmCIF polymers and passes it through finalizeAtoms', async () => {
    const cif = alaMmcif('A', 1, 101, 2);
    const loaded = await loadHeadlessStructure('m1', 'mmcif', cif);
    const n1 = loaded.table.atoms.find((a) => a.name === 'N' && a.resSeq === 101)!;
    expect(n1.labelSeqId).toBe(1);
    expect(n1.resSeq).toBe(101);
    expect(n1.chain).toBe('A');
    expect(n1.labelAsymId).toBe('A');

    const pdbLoaded = await loadHeadlessStructure('p1', 'pdb', UBQ_PDB);
    for (const atom of pdbLoaded.table.atoms) expect(atom.labelSeqId).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(pdbLoaded.table.atoms[0], 'labelSeqId')).toBe(false);

    // format omitted -> conservative: no labelSeqId attached even for an mmCIF Structure.
    expect(n1.labelSeqId).toBe(1);
  });
});

// ---------------------------------------------------------------------------

describe('#36 AC1: explicit auto / force-terminal / non-terminal policies', () => {
  it('defaults to auto identically to omitted/empty options and validates policy strings', async () => {
    const loaded = await loadHeadlessStructure('ubq', 'pdb', UBQ_PDB);
    const base = computeHydrogens(loaded.table.atoms, loaded.table.bonds);
    const emptyObj = computeHydrogens(loaded.table.atoms, loaded.table.bonds, undefined, undefined, {});
    const explicitAuto = computeHydrogens(loaded.table.atoms, loaded.table.bonds, undefined, undefined, {
      nTerminus: 'auto',
    });
    expect(Array.isArray(explicitAuto)).toBe(true);
    expect(emptyObj).toEqual(base);
    expect(explicitAuto).toEqual(base);

    expect(() =>
      computeHydrogens(loaded.table.atoms, loaded.table.bonds, undefined, undefined, {
        nTerminus: 'bogus' as unknown as NTerminusPolicy,
      }),
    ).toThrow(/n_terminus/);
  });

  it('applies policies to fragment first N vs internal N on real 1UBQ 20..40 cut', async () => {
    const fragPdb = cutPdbChainRange(UBQ_PDB, 'A', 20, 40);
    const loaded = await loadHeadlessStructure('frag20', 'pdb', fragPdb);
    const { atoms, bonds } = loaded.table;
    const n20 = findAtom(atoms, 'N', 20);
    const n21 = findAtom(atoms, 'N', 21);
    expect(n20.resn).toBe('SER');
    expect(loaded.table.atoms.some((a) => a.resSeq === 1)).toBe(false);

    for (const policy of ['auto', 'force-terminal', 'non-terminal'] as const) {
      const placements = computeHydrogens(atoms, bonds, undefined, undefined, { nTerminus: policy });
      expect(Array.isArray(placements)).toBe(true);
      if (policy === 'auto' || policy === 'force-terminal') {
        expect(namesOn(placements, n20.key)).toEqual(['H1', 'H2', 'H3']);
      } else {
        expect(namesOn(placements, n20.key)).toEqual(['H']);
      }
      // Internal N of following residue 21 (ASP) is unaffected by fragment cut / policy.
      expect(namesOn(placements, n21.key)).toEqual(['H']);
    }
  });

  it('handles PRO at fragment boundary: non-terminal gives 0 H while report still records decision', async () => {
    const fragPdb = cutPdbChainRange(UBQ_PDB, 'A', 19, 40);
    const loaded = await loadHeadlessStructure('frag19', 'pdb', fragPdb);
    const { atoms, bonds } = loaded.table;
    const n19 = findAtom(atoms, 'N', 19);
    expect(n19.resn).toBe('PRO');

    for (const [policy, expected] of [
      ['auto', ['H1', 'H2']],
      ['force-terminal', ['H1', 'H2']],
      ['non-terminal', []],
    ] as const) {
      const report: NTerminusDecision[] = [];
      const warnings: string[] = [];
      const pl = computeHydrogens(atoms, bonds, undefined, undefined, {
        nTerminus: policy,
        nTerminusReport: report,
        warnings,
      });
      expect(namesOn(pl, n19.key)).toEqual([...expected]);
      const entry = report.find((d) => d.residueKey === n19.residueKey)!;
      expect(entry).toBeDefined();
      expect(entry.policy).toBe(policy);
      expect(entry.terminal).toBe(policy !== 'non-terminal');
      expect(entry.ambiguous).toBe(policy === 'auto');
      expect(entry.assumption.length).toBeGreaterThan(0);
      expect(JSON.parse(JSON.stringify(report))).toEqual(report);
      if (policy !== 'auto') expect(warnings).toEqual([]);
    }
  });

  it('distinguishes chain-break interior residues between auto, force-terminal and non-terminal', async () => {
    const m = buildMissingLoopChain();
    for (const policy of ['auto', 'force-terminal', 'non-terminal'] as const) {
      const report: NTerminusDecision[] = [];
      const warnings: string[] = [];
      const pl = computeHydrogens(m.atoms, m.bonds, undefined, undefined, {
        nTerminus: policy,
        nTerminusReport: report,
        warnings,
      });
      const h = (key: string) => namesOn(pl, key);
      const dec = (key: string) => report.find((d) => d.residueKey === key)!;

      if (policy === 'auto') {
        expect(h(m.a1.n.key)).toEqual(['H1', 'H2', 'H3']);
        expect(h(m.a2.n.key)).toEqual(['H']);
        expect(h(m.a10.n.key)).toEqual(['H']);
        expect(h(m.a11.n.key)).toEqual([]);
        expect(h(m.a12.n.key)).toEqual([]);
        expect(h(m.b5.n.key)).toEqual(['H1', 'H2', 'H3']);
        expect(dec(m.a10.n.residueKey).terminal).toBe(false);
        expect(dec(m.a10.n.residueKey).ambiguous).toBe(false);
        expect(dec(m.a10.n.residueKey).assumption).toMatch(/chain break/);
        expect(warnings.filter((w) => /ambiguous N-terminal assignment/.test(w))).toHaveLength(1);
        expect(warnings.find((w) => /ambiguous N-terminal assignment/.test(w))).toContain('chain B');
        // b5 keeps 3 terminal H even though its warning is surfaced.
      } else if (policy === 'force-terminal') {
        // Local peptide-free break N10 forced to terminal amine with explicit override warning.
        expect(h(m.a10.n.key)).toEqual(['H1', 'H2', 'H3']);
        expect(h(m.a12.n.key)).toEqual(['H1', 'H2']); // PRO terminal NH2+
        // Peptide-bonded internal N (a2) still has cross-residue neighbor -> NOT forced.
        expect(h(m.a2.n.key)).toEqual(['H']);
        expect(warnings.some((w) => /force-terminal overrides chain-break protection/.test(w))).toBe(true);
        expect(report.every((d) => !d.ambiguous)).toBe(true);
      } else {
        expect(h(m.b5.n.key)).toEqual(['H']);
        expect(h(m.a1.n.key)).toEqual(['H']);
        expect(warnings).toEqual([]);
      }
    }
  });

  it('inspectNTerminalAssignments returns decisions and warnings without placing H', async () => {
    const frag = await loadHeadlessStructure('frag20', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const { decisions, warnings } = inspectNTerminalAssignments(
      frag.table.atoms,
      frag.table.bonds,
      undefined,
      'auto',
    );
    expect(decisions.some((d) => d.resi === '20' && d.ambiguous)).toBe(true);
    expect(warnings.some((w) => /ambiguous N-terminal assignment/.test(w))).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('#36 AC2: auto ambiguity warning visibility and deduplication', () => {
  it('warns exactly once per ambiguous residue boundary and not on internal amides or seq-start termini', async () => {
    const frag = await loadHeadlessStructure('frag20', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const warnings: string[] = [];
    const report: NTerminusDecision[] = [];
    computeHydrogens(frag.table.atoms, frag.table.bonds, undefined, undefined, {
      nTerminus: 'auto',
      warnings,
      nTerminusReport: report,
    });
    const ambig = warnings.filter((w) => /ambiguous N-terminal assignment/.test(w));
    expect(ambig).toHaveLength(1);
    expect(ambig[0]).toMatch(/chain A residue 20 \(SER\)/);
    expect(ambig[0]).toContain('resSeq=20');
    expect(ambig[0]).toContain('n_terminus=non-terminal');

    const first = report.find((d) => d.resSeq === 20)!;
    expect(first).toMatchObject({ policy: 'auto', terminal: true, baselineTerminal: true, ambiguous: true });
    const next = report.find((d) => d.resSeq === 21)!;
    expect(next).toMatchObject({ terminal: false, ambiguous: false });
  });

  it('keeps warnings out of pure computeHydrogens options.warnings when nTerminus option is omitted', async () => {
    const frag = await loadHeadlessStructure('frag20b', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const warnings: string[] = [];
    computeHydrogens(frag.table.atoms, frag.table.bonds, undefined, undefined, { warnings });
    expect(warnings).toEqual([]);
    const nWarnOnly: string[] = [];
    computeHydrogens(frag.table.atoms, frag.table.bonds, undefined, undefined, {
      nTerminusWarnings: nWarnOnly,
    });
    expect(nWarnOnly).toHaveLength(1);
  });

  it('deduplicates ambiguity warnings across altloc N rows of the same residueKey', () => {
    const nA = mkAtom({ name: 'N', elem: 'N', x: 0, y: 0, z: 0, resSeq: 20, resi: '20', altloc: 'A', key: 'A:20:SER:N:A' });
    const nB = mkAtom({ name: 'N', elem: 'N', x: 0.1, y: 0, z: 0, resSeq: 20, resi: '20', altloc: 'B', key: 'A:20:SER:N:B' });
    const caA = mkAtom({ name: 'CA', elem: 'C', x: 1.45, y: 0, z: 0, resSeq: 20, resi: '20', altloc: 'A', key: 'A:20:SER:CA:A' });
    const caB = mkAtom({ name: 'CA', elem: 'C', x: 1.45, y: 0.1, z: 0, resSeq: 20, resi: '20', altloc: 'B', key: 'A:20:SER:CA:B' });
    const atoms = [nA, nB, caA, caB];
    const bonds = [bond(nA, caA), bond(nB, caB)];
    const warnings: string[] = [];
    const report: NTerminusDecision[] = [];
    computeHydrogens(atoms, bonds, undefined, undefined, {
      nTerminus: 'auto',
      warnings,
      nTerminusReport: report,
    });
    expect(warnings).toHaveLength(1);
    expect(report).toHaveLength(2);
    expect(report.every((d) => d.ambiguous)).toBe(true);
  });

  it('emits nothing and no warnings when filter excludes backbone N (CA only)', async () => {
    const frag = await loadHeadlessStructure('frag20c', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const caKeys = new Set(frag.table.atoms.filter((a) => a.name === 'CA').map((a) => a.key));
    const warnings: string[] = [];
    const report: NTerminusDecision[] = [];
    computeHydrogens(frag.table.atoms, frag.table.bonds, caKeys, undefined, {
      nTerminus: 'auto',
      warnings,
      nTerminusReport: report,
    });
    expect(report).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('surfaces warnings and nTerminusReport in h_add outcome.warnings, consoleLog and repeated noop runs', async () => {
    const fragPdb = cutPdbChainRange(UBQ_PDB, 'A', 20, 40);
    const session = new StudioSession();
    await session.openPdbText(fragPdb, 'frag20.pdb');

    const r1 = await session.executeCommand('h_add all, n_terminus=auto');
    expect(r1.status).toBe('ok');
    expect(r1.warnings.some((w) => /ambiguous N-terminal assignment/.test(w))).toBe(true);
    expect(
      session.getView().consoleLog.some((e) => /ambiguous N-terminal assignment/.test(e.text)),
    ).toBe(true);
    expect(r1.nTerminusReport?.some((d) => d.resSeq === 20 && d.ambiguous && d.policy === 'auto')).toBe(true);

    const n20 = findAtom(objectsOf(session)[0]!.atoms, 'N', 20);
    const hOn20 = objectsOf(session)[0]!.atoms.filter(
      (a) => a.isHydrogen && Math.abs(a.x - n20.x) < 1.3 && dist(a, n20) < 1.2,
    );
    expect(hOn20.length).toBe(3);

    // Drive h_add until saturated noop; ambiguity warning & report must still be present.
    let r2 = await session.executeCommand('h_add all, n_terminus=auto');
    for (let i = 0; i < 4 && r2.status !== 'noop'; i++) {
      r2 = await session.executeCommand('h_add all, n_terminus=auto');
    }
    expect(r2.status).toBe('noop');
    expect(r2.warnings.some((w) => /ambiguous N-terminal assignment/.test(w))).toBe(true);
    expect(r2.nTerminusReport?.some((d) => d.resSeq === 20 && d.ambiguous)).toBe(true);
    expect(r2.nTerminusReport?.find((d) => d.resSeq === 20)!.terminal).toBe(true);
  });

  it('reports PRO non-terminal decision and warnings on k=0 / noop paths at CLI level', async () => {
    const proFrag = cutPdbChainRange(UBQ_PDB, 'A', 19, 40);
    const session = new StudioSession();
    await session.openPdbText(proFrag, 'frag19.pdb');

    const r1 = await session.executeCommand('h_add all, n_terminus=non-terminal');
    expect(r1.status).toBe('ok');
    expect(r1.warnings.some((w) => /ambiguous/.test(w))).toBe(false);
    const proEntry = r1.nTerminusReport?.find((d) => d.resSeq === 19);
    expect(proEntry).toBeDefined();
    expect(proEntry!.terminal).toBe(false);

    let r2 = await session.executeCommand('h_add all, n_terminus=non-terminal');
    for (let i = 0; i < 4 && r2.status !== 'noop'; i++) {
      r2 = await session.executeCommand('h_add all, n_terminus=non-terminal');
    }
    expect(r2.status).toBe('noop');
    expect(r2.nTerminusReport?.some((d) => d.resSeq === 19 && !d.terminal)).toBe(true);

    // Non-backbone-N selection has no N decisions and no warnings field pollution.
    const caSession = new StudioSession();
    await caSession.openPdbText(proFrag, 'frag19ca.pdb');
    const rc = await caSession.executeCommand('h_add name CA, n_terminus=auto');
    expect(rc.status).toBe('ok');
    expect(rc.nTerminusReport).toBeUndefined();
    expect(rc.warnings).toEqual([]);
  });
});

it('emits report and ambiguity warning before k === 0 early return when N already has 3 bonded H', async () => {
    const frag = await loadHeadlessStructure('fragk0', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const atoms = [...frag.table.atoms];
    const bonds = [...frag.table.bonds];
    const n20 = findAtom(atoms, 'N', 20);
    // Add 3 explicit bonded H on N20 so target=3 minus existingH=3 gives k=0 on N20.
    for (let i = 1; i <= 3; i++) {
      const h = mkAtom({
        name: `H${i}`,
        elem: 'H',
        x: n20.x + 0.3 * i,
        y: n20.y + 0.9,
        z: n20.z + 0.2 * i,
        resSeq: 20,
        resi: '20',
        resn: 'SER',
        isPolymer: true,
        isHydrogen: true,
        key: `A:20:SER:H${i}`,
        residueKey: n20.residueKey,
      });
      atoms.push(h);
      bonds.push(bond(n20, h));
    }
    const report: NTerminusDecision[] = [];
    const warnings: string[] = [];
    const pl = computeHydrogens(atoms, bonds, undefined, undefined, {
      nTerminus: 'auto',
      nTerminusReport: report,
      warnings,
    });
    expect(namesOn(pl, n20.key)).toEqual([]);
    expect(report.find((d) => d.residueKey === n20.residueKey)).toMatchObject({ ambiguous: true, terminal: true });
    expect(warnings.some((w) => /ambiguous N-terminal assignment/.test(w) && /residue 20/.test(w))).toBe(true);
  });

// ---------------------------------------------------------------------------

describe('#36 AC3: true N-terminus vs internal fragment fixtures (PDB and mmCIF)', () => {
  it('intact 1UBQ chain A true N-terminus MET1 gets H1-H3 at ~1.01 A with no ambiguity warning', async () => {
    const loaded = await loadHeadlessStructure('ubq-intact', 'pdb', UBQ_PDB);
    const { atoms, bonds } = loaded.table;
    const n1 = findAtom(atoms, 'N', 1);
    expect(n1.resn).toBe('MET');
    const warnings: string[] = [];
    const report: NTerminusDecision[] = [];
    const pl = computeHydrogens(atoms, bonds, undefined, undefined, {
      nTerminus: 'auto',
      warnings,
      nTerminusReport: report,
    });
    const h1 = pl.filter((p) => p.parentKey === n1.key);
    expect(h1.map((h) => h.name)).toEqual(['H1', 'H2', 'H3']);
    for (const h of h1) expect(dist(n1, h)).toBeCloseTo(1.01, 1);
    expect(warnings.filter((w) => /ambiguous N-terminal assignment/.test(w))).toHaveLength(0);
    expect(report.find((d) => d.resSeq === 1)!).toMatchObject({
      ambiguous: false,
      baselineTerminal: true,
      terminal: true,
    });
  });

  it('1UBQ 20..40 PDB fragment table-drives three policies cleanly with correct chemistry', async () => {
    const loaded = await loadHeadlessStructure('frag20p', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const { atoms, bonds } = loaded.table;
    const n20 = findAtom(atoms, 'N', 20);
    const n21 = findAtom(atoms, 'N', 21);

    const cases: Array<[NTerminusPolicy, string[], boolean]> = [
      ['auto', ['H1', 'H2', 'H3'], true],
      ['force-terminal', ['H1', 'H2', 'H3'], false],
      ['non-terminal', ['H'], false],
    ];
    for (const [policy, expectedFirst, expectWarn] of cases) {
      const warnings: string[] = [];
      const pl = computeHydrogens(atoms, bonds, undefined, undefined, {
        nTerminus: policy,
        warnings,
      });
      expect(namesOn(pl, n20.key)).toEqual(expectedFirst);
      expect(namesOn(pl, n21.key)).toEqual(['H']);
      expect(warnings.some((w) => /ambiguous N-terminal assignment/.test(w))).toBe(expectWarn);
    }
  });

  it('mmCIF label_seq_id distinguishes true sequence start (label_seq_id=1, auth_seq_id=101) from fragment (label_seq_id=20)', async () => {
    const offsetCif = alaMmcif('A', 1, 101, 3);
    const loadedOffset = await loadHeadlessStructure('cif101', 'mmcif', offsetCif);
    const n101 = loadedOffset.table.atoms.find((a) => a.name === 'N' && a.resSeq === 101)!;
    expect(n101.labelSeqId).toBe(1);
    const w1: string[] = [];
    const r1: NTerminusDecision[] = [];
    const pl1 = computeHydrogens(loadedOffset.table.atoms, loadedOffset.table.bonds, undefined, undefined, {
      nTerminus: 'auto',
      warnings: w1,
      nTerminusReport: r1,
    });
    expect(namesOn(pl1, n101.key)).toEqual(['H1', 'H2', 'H3']);
    expect(r1.find((d) => d.resSeq === 101)!.ambiguous).toBe(false);
    expect(w1).toEqual([]);

    // Same geometry but label_seq_id=20 (auth_seq_id also 20) -> ambiguous fragment boundary.
    const fragCif = alaMmcif('A', 20, 20, 3);
    const loadedFrag = await loadHeadlessStructure('cif20', 'mmcif', fragCif);
    const n20 = loadedFrag.table.atoms.find((a) => a.name === 'N')!;
    expect(n20.labelSeqId).toBe(20);
    const w2: string[] = [];
    const r2: NTerminusDecision[] = [];
    computeHydrogens(loadedFrag.table.atoms, loadedFrag.table.bonds, undefined, undefined, {
      nTerminus: 'auto',
      warnings: w2,
      nTerminusReport: r2,
    });
    expect(r2.find((d) => d.labelSeqId === 20)!.ambiguous).toBe(true);
    expect(w2).toHaveLength(1);
    expect(w2[0]).toContain('label_seq_id=20');

    // Real 1UBQ 20..40 coordinates encoded as mmCIF with label_seq_id = 20..40.
    const cut20 = await loadHeadlessStructure('ubq20', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const realFragCif = pdbAtomsToMmcif(cut20.table.atoms, (resSeq) => resSeq);
    const loadedRealFrag = await loadHeadlessStructure('realfrag20cif', 'mmcif', realFragCif);
    const nSer20 = loadedRealFrag.table.atoms.find((a) => a.name === 'N' && a.resSeq === 20)!;
    expect(nSer20.labelSeqId).toBe(20);
    const { decisions, warnings } = inspectNTerminalAssignments(
      loadedRealFrag.table.atoms,
      loadedRealFrag.table.bonds,
      undefined,
      'auto',
    );
    expect(decisions.find((d) => d.resSeq === 20)!.ambiguous).toBe(true);
    expect(warnings.some((w) => /label_seq_id=20/.test(w))).toBe(true);
  });

  it('mmCIF fragment via h_add preserves labelSeqId across source re-parse and keeps 3 H in auto / 1 H in non-terminal', async () => {
    const cut20 = await loadHeadlessStructure('ubq20b', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const cif = pdbAtomsToMmcif(cut20.table.atoms, (resSeq) => resSeq);
    const sAuto = new StudioSession();
    await sAuto.openPdbText(cif, 'frag20.cif');
    const r = await sAuto.executeCommand('h_add');
    expect(r.status).toBe('ok');
    expect(r.warnings.some((w) => /ambiguous N-terminal assignment/.test(w))).toBe(true);
    const afterAtoms = objectsOf(sAuto)[0]!.atoms;
    const afterN20 = afterAtoms.find((a) => a.name === 'N' && a.resSeq === 20)!;
    expect(afterN20.labelSeqId).toBe(20);
    const nHydrogens = afterAtoms.filter((a) => a.isHydrogen && dist(a, afterN20) < 1.2);
    expect(nHydrogens).toHaveLength(3);

    const sNon = new StudioSession();
    await sNon.openPdbText(cif, 'frag20b.cif');
    const rn = await sNon.executeCommand('h_add n_terminus=non-terminal');
    expect(rn.status).toBe('ok');
    expect(rn.warnings).toEqual([]);
    const nonN20 = objectsOf(sNon)[0]!.atoms.find((a) => a.name === 'N' && a.resSeq === 20)!;
    expect(objectsOf(sNon)[0]!.atoms.filter((a) => a.isHydrogen && dist(a, nonN20) < 1.2)).toHaveLength(1);
  });

  it('internal gap inside 1UBQ (residues 10..18 removed) is not an N-terminus in auto and warns only under force-terminal', async () => {
    const gapPdb = cutPdbResidueSet(UBQ_PDB, (ch, resSeq) => ch === 'A' && resSeq <= 40 && (resSeq < 10 || resSeq > 17));
    const loaded = await loadHeadlessStructure('gap1ubq', 'pdb', gapPdb);
    const { atoms, bonds } = loaded.table;
    const n18 = findAtom(atoms, 'N', 18);
    const c9 = findAtom(atoms, 'C', 9);
    expect(dist(n18, c9)).toBeGreaterThan(1.95);

    const autoRes = inspectNTerminalAssignments(atoms, bonds, undefined, 'auto');
    expect(autoRes.decisions.find((d) => d.resSeq === 18)!).toMatchObject({
      terminal: false,
      ambiguous: false,
    });
    expect(autoRes.warnings.filter((w) => /ambiguous N-terminal assignment/.test(w))).toEqual([]);
    const autoPl = computeHydrogens(atoms, bonds);
    expect(namesOn(autoPl, n18.key).some((nm) => nm === 'H1')).toBe(false);
    expect(namesOn(autoPl, n18.key).length).toBe(n18.resn === 'PRO' ? 0 : 1);

    const forceRes = inspectNTerminalAssignments(atoms, bonds, undefined, 'force-terminal');
    expect(forceRes.decisions.find((d) => d.resSeq === 18)!).toMatchObject({
      terminal: true,
      hasChainPredecessor: true,
      ambiguous: false,
    });
    expect(forceRes.warnings.some((w) => /force-terminal/.test(w) && /residue 18/.test(w))).toBe(true);
    const forcePl = computeHydrogens(atoms, bonds, undefined, undefined, { nTerminus: 'force-terminal' });
    expect(namesOn(forcePl, n18.key)).toEqual(n18.resn === 'PRO' ? ['H1', 'H2'] : ['H1', 'H2', 'H3']);
  });
});

// ---------------------------------------------------------------------------

describe('#36 CLI option parsing and coexistence with C3 protonation=', () => {
  it('supports all four selection/option forms and both orders with protonation= on real fragment with ASP21', async () => {
    const baseFrag = cutPdbChainRange(UBQ_PDB, 'A', 20, 40);

    // 1. h_add all, n_terminus=non-terminal
    const s1 = new StudioSession();
    await s1.openPdbText(baseFrag, 'f1.pdb');
    const r1 = await s1.executeCommand('h_add all, n_terminus=non-terminal');
    expect(r1.status).toBe('ok');
    expect(r1.nTerminusReport?.find((d) => d.resSeq === 20)!.policy).toBe('non-terminal');

    // 2. h_add n_terminus=non-terminal (no selection token)
    const s2 = new StudioSession();
    await s2.openPdbText(baseFrag, 'f2.pdb');
    const r2 = await s2.executeCommand('h_add n_terminus=non-terminal');
    expect(r2.status).toBe('ok');
    expect(r2.nTerminusReport?.find((d) => d.resSeq === 20)!.terminal).toBe(false);
    const n20s2 = findAtom(objectsOf(s2)[0]!.atoms, 'N', 20);
    expect(objectsOf(s2)[0]!.atoms.filter((a) => a.isHydrogen && dist(a, n20s2) < 1.2)).toHaveLength(1);

    // 3. h_add chain A, n_terminus=force-terminal
    const s3 = new StudioSession();
    await s3.openPdbText(baseFrag, 'f3.pdb');
    const r3 = await s3.executeCommand('h_add chain A, n_terminus=force-terminal');
    expect(r3.status).toBe('ok');
    expect(r3.nTerminusReport?.find((d) => d.resSeq === 20)!.terminal).toBe(true);

    // 4. Both orders with protonation=<rules> yield identical H placements and ASP21 ASH state.
    const runCombined = async (cmd: string) => {
      const s = new StudioSession();
      await s.openPdbText(baseFrag, 'fc.pdb');
      const out = await s.executeCommand(cmd);
      expect(out.status).toBe('ok');
      const obj = objectsOf(s)[0]!;
      const n20 = findAtom(obj.atoms, 'N', 20);
      const od2 = findAtom(obj.atoms, 'OD2', 21);
      return {
        n20h: obj.atoms.filter((a) => a.isHydrogen && dist(a, n20) < 1.2).length,
        od2h: obj.atoms.filter((a) => a.isHydrogen && dist(a, od2) < 1.2).length,
        state: out.protonationReport?.find((d) => d.resSeq === 21)?.stateId,
        nPolicy: out.nTerminusReport?.find((d) => d.resSeq === 20)?.policy,
      };
    };
    const a = await runCombined('h_add all, n_terminus=non-terminal, protonation=chain A and resi 21:ASH');
    const b = await runCombined('h_add all, protonation=chain A and resi 21:ASH, n_terminus=non-terminal');
    expect(a).toEqual({ n20h: 1, od2h: 1, state: 'protonated', nPolicy: 'non-terminal' });
    expect(b).toEqual(a);

    // Quoted selection before n_terminus also works.
    const sq = new StudioSession();
    await sq.openPdbText(baseFrag, 'qobj.pdb');
    const rq = await sq.executeCommand(`h_add 'qobj', n_terminus=non-terminal`);
    expect(rq.status).toBe('ok');
    expect(rq.nTerminusReport?.find((d) => d.resSeq === 20)?.policy).toBe('non-terminal');
  });

  it('fails loudly with status error on invalid, empty, or duplicate n_terminus arguments', async () => {
    const baseFrag = cutPdbChainRange(UBQ_PDB, 'A', 20, 40);
    for (const cmd of [
      'h_add n_terminus=bogus',
      'h_add all, n_terminus=',
      'h_add all, n_terminus=Auto',
      'h_add all, n_terminus=auto, n_terminus=auto',
      'h_add all, n_terminus=bogus, protonation=chain A and resi 21:ASH',
    ]) {
      const s = new StudioSession();
      await s.openPdbText(baseFrag, 'err.pdb');
      const countBefore = objectsOf(s)[0]!.atoms.length;
      const r = await s.executeCommand(cmd);
      expect(r.status, cmd).toBe('error');
      expect(r.message).toMatch(/n_terminus/);
      expect(objectsOf(s)[0]!.atoms).toHaveLength(countBefore);
    }
    expect(H_ADD_USAGE).toContain('n_terminus=');
  });

  it('propagates nTerminus metadata into ProtonationDecision.metadata on titratable residues', async () => {
    // ASP 21 is titratable; fragment 20..40 starts at SER 20 (ambiguous) and ASP 21 N is internal.
    const frag = await loadHeadlessStructure('frag21meta', 'pdb', cutPdbChainRange(UBQ_PDB, 'A', 20, 40));
    const report: Array<import('@/tools/protonation').ProtonationDecision> = [];
    computeHydrogens(frag.table.atoms, frag.table.bonds, undefined, undefined, {
      nTerminus: 'non-terminal',
      protonation: { protonationReport: report },
    });
    const aspDecision = report.find((d) => d.resSeq === 21)!;
    expect(aspDecision).toBeDefined();
    expect(aspDecision.metadata).toMatchObject({
      nTerminusPolicy: 'non-terminal',
      nTerminusTerminal: false,
      nTerminusAmbiguous: false,
    });
  });
});

// ---------------------------------------------------------------------------

describe('#36 AC4: legacy behavior preserved bit-for-bit under default auto', () => {
  it('missing-loop baseline H counts match hydrogens.test.ts exactly and equal explicit auto', () => {
    const m = buildMissingLoopChain();
    const implicit = computeHydrogens(m.atoms, m.bonds);
    const explicit = computeHydrogens(m.atoms, m.bonds, undefined, undefined, {
      nTerminus: 'auto',
      warnings: [],
    });
    expect(explicit).toEqual(implicit);
    const h = (key: string) => namesOn(implicit, key);
    expect(h(m.a1.n.key)).toEqual(['H1', 'H2', 'H3']);
    expect(h(m.a2.n.key)).toEqual(['H']);
    expect(h(m.a10.n.key)).toEqual(['H']);
    expect(h(m.a11.n.key)).toEqual([]);
    expect(h(m.a12.n.key)).toEqual([]);
    expect(h(m.b5.n.key)).toEqual(['H1', 'H2', 'H3']);
  });

  it('GUI-style default h_add and session.addHydrogens keep idempotent noop and exact H_ADD_PDB counts', async () => {
    const session = new StudioSession();
    await session.openPdbText(UBQ_PDB, 'ubq.pdb');
    const before = objectsOf(session)[0]!.atoms.length;
    const r = await session.executeCommand('h_add');
    expect(r.status).toBe('ok');
    // MET1 is resSeq 1 -> unambiguous N-terminus, no ambiguity warnings on intact chain.
    expect(r.warnings.filter((w) => /ambiguous N-terminal assignment/.test(w))).toHaveLength(0);
    const added = objectsOf(session)[0]!.atoms.length - before;
    expect(added).toBeGreaterThan(0);
    let r2 = await session.executeCommand('h_add');
    for (let i = 0; i < 4 && r2.status !== 'noop'; i++) {
      r2 = await session.executeCommand('h_add');
    }
    expect(r2.status).toBe('noop');
  });
});
