import {
  finalizeAtoms,
  SOLVENT_RESN,
  type AtomTable,
  type RawAtom,
  type SecondaryStructureCode,
} from './atoms';
import { MULTI_MODEL_WARNING } from './constants';
import type { BondTopologyStatus } from './state';

/**
 * PDB files are parsed into atoms by Mol* (Option A: one extraction source for
 * both PDB and mmCIF). This module only provides the pure pre-scan used for
 * metadata/warnings and for the PDB-specific HELIX/SHEET/SEGID columns that
 * Mol*'s PDB parser does not preserve.
 */
export interface ParsedStructure {
  table: AtomTable;
  warnings: string[];
  title?: string;
  hasLigand: boolean;
  hasPlddt: boolean;
  /** Provenance of `table.bonds` (pure fallback marks `'inferred'`). */
  bondTopologyStatus?: BondTopologyStatus;
  /** True only for the pure no-viewer fallback (never used by the app path). */
  unverified?: boolean;
}

export interface PdbPrecheck {
  warnings: string[];
  title?: string;
  hasLigand: boolean;
  hasPlddt: boolean;
  /** Residue key `${chain}|${resSeq}${insCode}` -> code from HELIX/SHEET records (or explicit 'L' coil). */
  ssByResidue: Map<string, SecondaryStructureCode>;
  /** Atom serial -> SEGID column (trimmed; empty when absent). */
  segiBySerial: Map<number, string>;
}

export interface PdbScan extends PdbPrecheck {
  raw: RawAtom[];
}

const TWO_LETTER_ELEMENTS = new Set([
  'CL', 'BR', 'FE', 'ZN', 'MG', 'MN', 'CA', 'NA', 'CU', 'CO', 'NI', 'CD', 'HG', 'SE', 'SI', 'LI', 'AL', 'AG', 'AU', 'PT', 'PB', 'SN', 'CS', 'BA', 'SR', 'RB', 'ZR', 'MO', 'RU', 'RH', 'PD', 'OS', 'IR', 'TL', 'BI', 'BE', 'CR', 'GA', 'GE', 'AS', 'KR', 'XE', 'RN', 'FR', 'RA', 'AC', 'TH', 'PA', 'NP', 'PU',
]);

function parseElement(line: string, atomName: string, record: string): string {
  const field = line.length >= 78 ? line.slice(76, 78).trim() : '';
  if (field) {
    const letters = field.replace(/[^A-Za-z]/g, '');
    if (letters) return letters.length >= 2 ? letters[0].toUpperCase() + letters.slice(1).toLowerCase() : letters[0].toUpperCase();
  }
  const rawField = line.length >= 14 ? line.slice(12, 14) : '';
  const letters = atomName.replace(/[^A-Za-z]/g, '');
  if (!letters) return '';
  const firstIsSpace = rawField.length > 0 && rawField[0] === ' ';
  if (!firstIsSpace) {
    const two = letters.slice(0, 2).toUpperCase();
    if (record === 'HETATM' && letters.length >= 2 && TWO_LETTER_ELEMENTS.has(two)) {
      return two[0] + two[1].toLowerCase();
    }
  }
  if (record === 'ATOM') {
    // Protein/nucleic atom names start with C/N/O/S/P/H; two-letter "CA" is carbon-alpha.
    return letters[0].toUpperCase();
  }
  // Common element symbols sorted longest-first.
  const up = letters.toUpperCase();
  for (let len = Math.min(2, up.length); len >= 1; len--) {
    const cand = up.slice(0, len);
    if (TWO_LETTER_ELEMENTS.has(cand)) {
      if (len === 2) return cand[0] + cand[1].toLowerCase();
      return cand;
    }
  }
  return up[0] ?? '';
}

function normalizeIns(value: string): string {
  const v = value.trim();
  return v === '.' || v === '?' ? '' : v;
}

interface HelixSheetRow {
  kind: 'H' | 'S';
  initChain: string;
  initSeq: number;
  initIns: string;
  endChain: string;
  endSeq: number;
  endIns: string;
}

function parseHelixSheetRows(text: string): HelixSheetRow[] {
  const rows: HelixSheetRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const rec = line.slice(0, 6).trim();
    if (rec !== 'HELIX' && rec !== 'SHEET') continue;
    if (line.length < 38) continue;
    let initChain = '';
    let initSeq = 0;
    let initIns = '';
    let endChain = '';
    let endSeq = 0;
    let endIns = '';
    if (rec === 'HELIX') {
      initChain = line.slice(19, 20).trim();
      initSeq = Number.parseInt(line.slice(21, 25).trim(), 10);
      initIns = normalizeIns(line.slice(25, 26));
      endChain = line.slice(31, 32).trim();
      endSeq = Number.parseInt(line.slice(33, 37).trim(), 10);
      endIns = normalizeIns(line.slice(37, 38));
    } else {
      initChain = line.slice(21, 22).trim();
      initSeq = Number.parseInt(line.slice(22, 26).trim(), 10);
      initIns = normalizeIns(line.slice(26, 27));
      endChain = line.slice(32, 33).trim();
      endSeq = Number.parseInt(line.slice(33, 37).trim(), 10);
      endIns = normalizeIns(line.slice(37, 38));
    }
    if (!Number.isFinite(initSeq) || !Number.isFinite(endSeq)) continue;
    if (!initChain || initChain !== endChain || endSeq < initSeq) continue;
    rows.push({ kind: rec === 'HELIX' ? 'H' : 'S', initChain, initSeq, initIns, endChain, endSeq, endIns });
  }
  return rows;
}

/**
 * Pure HELIX/SHEET parser. Returns a map keyed by `${chain}|${resSeq}${insCode}`.
 * A range without an insertion code applies to every residue in that numeric
 * range, while an endpoint insertion code constrains the matching endpoint.
 */
export function parsePdbSecondaryStructure(text: string): Map<string, SecondaryStructureCode> {
  const out = new Map<string, SecondaryStructureCode>();
  for (const row of parseHelixSheetRows(text)) {
    for (let seq = row.initSeq; seq <= row.endSeq; seq++) {
      // Only expand endpoint insertion codes; interior residues use the plain key.
      const endpointIns = seq === row.initSeq && row.initIns
        ? row.initIns
        : seq === row.endSeq && row.endIns
          ? row.endIns
          : '';
      const key = `${row.initChain}|${seq}${endpointIns}`;
      if (!out.has(key)) out.set(key, row.kind);
    }
  }
  return out;
}

/** Pure SEGID extractor keyed by PDB atom serial (first model only). */
export function parsePdbSegi(text: string): Map<number, string> {
  const out = new Map<number, string>();
  let modelsSeen = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('MODEL ')) {
      modelsSeen += 1;
      if (modelsSeen > 1) break;
      continue;
    }
    // Only the first model is loaded; later models must not overwrite segids
    // when serials repeat across models.
    if (line.startsWith('ENDMDL')) break;
    const rec = line.slice(0, 6);
    if (rec !== 'ATOM  ' && rec !== 'HETATM') continue;
    if (line.length < 54) continue;
    const serial = Number.parseInt(line.slice(6, 11).trim(), 10);
    if (!Number.isFinite(serial)) continue;
    if (out.has(serial)) continue;
    const segi = line.length >= 76 ? line.slice(72, 76).trim() : '';
    out.set(serial, segi);
  }
  return out;
}

/**
 * Returns the explicit per-residue SS annotation (`'H' | 'S' | 'L' | ''`) or
 * `undefined` when the PDB supplied no record for this residue. Explicit coil
 * (`'L'`) is distinct from missing (`undefined`).
 */
function secondaryStructureLookup(
  ssByResidue: Map<string, SecondaryStructureCode>,
  chain: string,
  resSeq: number,
  insCode: string,
): SecondaryStructureCode | undefined {
  return ssByResidue.get(`${chain}|${resSeq}${insCode}`) ?? ssByResidue.get(`${chain}|${resSeq}`);
}

function scanPdb(text: string): PdbScan {
  const lines = text.split(/\r?\n/);
  const raw: RawAtom[] = [];
  const warnings: string[] = [];
  let title: string | undefined;
  let modelsSeen = 0;
  let inFirstModel: boolean | null = null;
  let sawAlphaFold = /alphafold|esmfold/i.test(text.slice(0, 4000));
  let hasLigand = false;
  let coordinateOutlier = false;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const record = line.slice(0, 6);
    if (record === 'HEADER' && !title) {
      title = line.slice(10, 50).trim();
      continue;
    }
    if (record === 'MODEL ') {
      modelsSeen++;
      inFirstModel = modelsSeen === 1;
      continue;
    }
    if (record === 'ENDMDL') {
      if (inFirstModel) inFirstModel = false;
      continue;
    }
    if (record === 'REMARK' && /ALPHAFOLD|ESMFOLD/i.test(line)) {
      sawAlphaFold = true;
      continue;
    }
    if (record !== 'ATOM  ' && record !== 'HETATM') continue;
    // Keep scanning after the first model so every later MODEL is counted,
    // but only collect atoms that belong to the first model.
    if (inFirstModel === false) continue;
    if (line.length < 54) continue;
    const atomName = line.slice(12, 16).trim();
    const altloc = line.slice(16, 17).trim();
    const resn = line.slice(17, 20).trim().toUpperCase();
    const chain = line.slice(21, 22).trim();
    const resSeqStr = line.slice(22, 26).trim();
    const insCode = line.slice(26, 27).trim();
    const x = Number.parseFloat(line.slice(30, 38));
    const y = Number.parseFloat(line.slice(38, 46));
    const z = Number.parseFloat(line.slice(46, 54));
    const bfactorRaw = line.slice(60, 66).trim();
    const bfactor = bfactorRaw ? Number.parseFloat(bfactorRaw) : 0;
    const occRaw = line.slice(54, 60).trim();
    const occupancy = occRaw ? Number.parseFloat(occRaw) : 1;
    const serial = Number.parseInt(line.slice(6, 11).trim(), 10);
    const segi = line.length >= 76 ? line.slice(72, 76).trim() : '';
    const resSeq = Number.parseInt(resSeqStr, 10);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(resSeq)) {
      continue;
    }
    if (Math.abs(x) > 1e5 || Math.abs(y) > 1e5 || Math.abs(z) > 1e5) coordinateOutlier = true;
    if (!atomName) continue;
    const isPolymer = record === 'ATOM  ';
    const isSolvent = SOLVENT_RESN.has(resn);
    if (!isPolymer && !isSolvent) hasLigand = true;
    raw.push({
      id: Number.isFinite(serial) ? serial : 0,
      chain: chain || '',
      resSeq,
      insCode: normalizeIns(insCode),
      resn,
      name: atomName,
      altloc: normalizeIns(altloc),
      elem: parseElement(line, atomName, record.trim()),
      x,
      y,
      z,
      isPolymer,
      isSolvent,
      bfactor: Number.isFinite(bfactor) ? bfactor : 0,
      occupancy: Number.isFinite(occupancy) ? occupancy : 1,
      segi,
    });
  }

  if (modelsSeen > 1) {
    warnings.push(MULTI_MODEL_WARNING);
  }
  if (coordinateOutlier) {
    warnings.push('Some atom coordinates look unusually large; check the input file.');
  }
  if (!raw.length) {
    throw new Error('No ATOM/HETATM records with valid coordinates were found in PDB data.');
  }

  const ssByResidue = parsePdbSecondaryStructure(text);
  const segiBySerial = parsePdbSegi(text);
  for (const atom of raw) {
    atom.ss = secondaryStructureLookup(ssByResidue, atom.chain, atom.resSeq, atom.insCode) ?? '';
    atom.segi = segiBySerial.get(atom.id ?? 0) ?? '';
  }
  const isOrganic = raw.some((a) => !a.isPolymer && !(a.isSolvent || SOLVENT_RESN.has(a.resn.trim().toUpperCase())));
  return {
    warnings,
    title,
    hasLigand: hasLigand || isOrganic,
    hasPlddt: sawAlphaFold,
    ssByResidue,
    segiBySerial,
    raw,
  };
}

/**
 * Pre-scan only: metadata, warnings and the PDB-specific ss/SEGID tables.
 * Atom extraction in the app always goes through Mol*.
 */
export function parsePdbText(text: string): PdbPrecheck {
  const scan = scanPdb(text);
  return {
    warnings: scan.warnings,
    title: scan.title,
    hasLigand: scan.hasLigand,
    hasPlddt: scan.hasPlddt,
    ssByResidue: scan.ssByResidue,
    segiBySerial: scan.segiBySerial,
  };
}

/**
 * Merge PDB-only ss/SEGID annotations onto RawAtoms extracted by Mol*.
 * Only residues with an explicit entry in `ssByResidue` (including explicit `'L'`
 * coil) override Mol*'s secondary structure; unannotated residues in a partially
 * annotated chain keep `atom.ss` (e.g. Kabsch–Sander DSSP).
 */
export function mergePdbAnnotations(raw: RawAtom[], precheck: PdbPrecheck): RawAtom[] {
  return raw.map((atom) => {
    const annotated = secondaryStructureLookup(precheck.ssByResidue, atom.chain, atom.resSeq, atom.insCode);
    return {
      ...atom,
      ss: annotated !== undefined ? annotated : atom.ss || '',
      segi: precheck.segiBySerial.get(atom.id ?? 0) ?? '',
    };
  });
}

/** Pure raw-atom extraction used only by the no-viewer fallback/test doubles. */
export function parsePdbRawAtomsFallback(text: string): RawAtom[] {
  return scanPdb(text).raw;
}

/**
 * Pure fallback for headless/unit use when no Mol* viewer is mounted. The app
 * path never uses it; it exists so session logic can be tested without WebGL.
 * Its bond graph contains only geometrically inferred non-metal covalent bonds
 * (no PDB CONECT records and no Mol* metal-coordination bonds); callers needing
 * metal coordination edges must supply the Mol* bond table explicitly.
 */
export function parsePdbStructureFallback(text: string, objectId: string): ParsedStructure {
  const scan = scanPdb(text);
  const table = finalizeAtoms(objectId, scan.raw);
  return {
    table,
    warnings: scan.warnings,
    title: scan.title,
    hasLigand: scan.hasLigand || table.atoms.some((a) => a.isOrganic),
    hasPlddt: scan.hasPlddt,
    bondTopologyStatus: 'inferred',
    unverified: true,
  };
}
