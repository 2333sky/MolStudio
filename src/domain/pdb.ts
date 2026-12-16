import { finalizeAtoms, SOLVENT_RESN, type AtomTable, type RawAtom } from './atoms';

export interface ParsedStructure {
  table: AtomTable;
  warnings: string[];
  title?: string;
  hasLigand: boolean;
  hasPlddt: boolean;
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

export function parsePdbText(text: string, objectId: string): ParsedStructure {
  const lines = text.split(/\r?\n/);
  const raw: RawAtom[] = [];
  const warnings: string[] = [];
  let title: string | undefined;
  let modelsSeen = 0;
  let inFirstModel: boolean | null = null;
  let stopped = false;
  let sawAlphaFold = /alphafold|esmfold/i.test(text.slice(0, 4000));
  let hasLigand = false;
  let truncatedModel = false;
  let coordinateOutlier = false;

  for (let li = 0; li < lines.length && !stopped; li++) {
    const line = lines[li];
    const record = line.slice(0, 6);
    if (record === 'HEADER' && !title) {
      title = line.slice(10, 50).trim();
      continue;
    }
    if (record === 'MODEL ') {
      modelsSeen++;
      if (modelsSeen === 1) {
        inFirstModel = true;
      } else {
        truncatedModel = true;
        stopped = true;
      }
      continue;
    }
    if (record === 'ENDMDL') {
      if (inFirstModel) {
        stopped = true;
      }
      continue;
    }
    if (record === 'REMARK' && /ALPHAFOLD|ESMFOLD/i.test(line)) {
      sawAlphaFold = true;
      continue;
    }
    if (record !== 'ATOM  ' && record !== 'HETATM') continue;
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
      chain: chain || '',
      resSeq,
      insCode: insCode === '.' || insCode === '?' ? '' : insCode,
      resn,
      name: atomName,
      altloc: altloc === '.' || altloc === '?' ? '' : altloc,
      elem: parseElement(line, atomName, record.trim()),
      x,
      y,
      z,
      isPolymer,
      isSolvent,
      bfactor: Number.isFinite(bfactor) ? bfactor : 0,
    });
  }

  if (modelsSeen > 1 || truncatedModel) {
    warnings.push('Multi-model file: only the first model is loaded (trajectory support is P2).');
  }
  if (coordinateOutlier) {
    warnings.push('Some atom coordinates look unusually large; check the input file.');
  }
  if (!raw.length) {
    throw new Error('No ATOM/HETATM records with valid coordinates were found in PDB data.');
  }

  const table = finalizeAtoms(objectId, raw);
  return {
    table,
    warnings,
    title,
    hasLigand: hasLigand || table.atoms.some((a) => a.isOrganic),
    hasPlddt: sawAlphaFold,
  };
}
